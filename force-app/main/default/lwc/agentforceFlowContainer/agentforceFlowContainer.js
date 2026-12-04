import { LightningElement, api, wire } from 'lwc';
import { subscribe, unsubscribe, publish, MessageContext } from 'lightning/messageService';
import AGENTFORCE_SESSION_CHANNEL from '@salesforce/messageChannel/AgentforceSessionChannel__c';
import getMessagingSessionId from '@salesforce/apex/AgentforceFlowController.getMessagingSessionId';

/**
 * @description Agentforce Flow Container
 * Renders a Screen Flow when an Agentforce chat conversation starts,
 * passing the conversationId as an input variable.
 */
export default class AgentforceFlowContainer extends LightningElement {

    // ==================== CPE CONFIGURATION ====================

    _configJson = '';

    @api
    get configJson() {
        return this._configJson;
    }

    set configJson(val) {
        this._configJson = val;
        this._applyConfigJson();
    }

    // Flow Configuration
    @api flowApiName = '';
    @api inputVariableName = 'conversationId';
    @api sendCompletionMessage = false;
    @api completionMessage = 'Flow completed';

    // ==================== LMS MESSAGE CONTEXT ====================

    @wire(MessageContext)
    messageContext;

    // ==================== INTERNAL STATE ====================

    _lmsSubscription = null;
    _conversationId = null;
    _sessionId = null;
    _showFlow = false;
    _flowFinished = false;

    // ==================== COMPUTED PROPERTIES ====================

    get showFlow() {
        return this._showFlow && this.flowApiName;
    }

    get flowInputVariables() {
        if (!this._conversationId || !this.inputVariableName) {
            return [];
        }
        return [
            {
                name: this.inputVariableName,
                type: 'String',
                value: this._conversationId
            }
        ];
    }

    // ==================== LIFECYCLE ====================

    _subscribed = false;

    connectedCallback() {
        this._applyConfigJson();
        console.log('[AgentforceFlowContainer] Connected, flowApiName:', this.flowApiName);
    }

    renderedCallback() {
        // Subscribe in renderedCallback to ensure messageContext is ready
        if (!this._subscribed && this.messageContext) {
            this._subscribeToLMS();
            this._subscribed = true;

            // Check for already-active conversation (started on another page)
            this._checkForActiveConversation();
        }
    }

    /**
     * Check if there's already an active conversation (e.g., started on another page)
     * Uses sessionStorage conversationId from agentforceChat
     * If no conversation exists, still shows the flow without input variable
     */
    async _checkForActiveConversation() {
        // Get conversationId from sessionStorage (set by agentforceChat)
        const storedConversationId = sessionStorage.getItem('agentforce_conversation_id');
        const conversationEnded = sessionStorage.getItem('agentforce_conversation_ended') === 'true';

        console.log('[AgentforceFlowContainer] Checking for active conversation:', {
            storedConversationId,
            conversationEnded,
            showFlow: this._showFlow,
            flowApiName: this.flowApiName
        });

        // Don't proceed if flow is already showing or no flow configured
        if (this._showFlow || !this.flowApiName) {
            return;
        }

        if (storedConversationId && !conversationEnded) {
            console.log('[AgentforceFlowContainer] Active conversation detected from sessionStorage');
            // Resolve the real MessagingSession ID
            await this._resolveAndRenderFlow(storedConversationId, storedConversationId);
        } else {
            // No active conversation - show flow without input variable
            console.log('[AgentforceFlowContainer] No active conversation, showing flow without input variable');
            this._showFlow = true;
            this._flowFinished = false;
        }
    }

    disconnectedCallback() {
        this._unsubscribeFromLMS();
        this._subscribed = false;
    }

    // ==================== CONFIGURATION ====================

    _applyConfigJson() {
        if (!this.configJson) {
            return;
        }

        try {
            const config = typeof this.configJson === 'string'
                ? JSON.parse(this.configJson)
                : this.configJson;

            if (config.flowApiName !== undefined) this.flowApiName = config.flowApiName;
            if (config.inputVariableName !== undefined) this.inputVariableName = config.inputVariableName;
            if (config.sendCompletionMessage !== undefined) this.sendCompletionMessage = config.sendCompletionMessage;
            if (config.completionMessage !== undefined) this.completionMessage = config.completionMessage;

            console.log('[AgentforceFlowContainer] Config applied:', {
                flowApiName: this.flowApiName,
                inputVariableName: this.inputVariableName,
                sendCompletionMessage: this.sendCompletionMessage
            });
        } catch (e) {
            console.error('[AgentforceFlowContainer] Failed to parse configJson:', e);
        }
    }

    // ==================== LMS SUBSCRIPTION ====================

    _subscribeToLMS() {
        if (this._lmsSubscription) {
            return;
        }

        this._lmsSubscription = subscribe(
            this.messageContext,
            AGENTFORCE_SESSION_CHANNEL,
            (message) => this._handleLMSMessage(message)
        );
        console.log('[AgentforceFlowContainer] Subscribed to LMS channel');
    }

    _unsubscribeFromLMS() {
        if (this._lmsSubscription) {
            unsubscribe(this._lmsSubscription);
            this._lmsSubscription = null;
            console.log('[AgentforceFlowContainer] Unsubscribed from LMS channel');
        }
    }

    _handleLMSMessage(message) {
        const { eventType, sessionId, data } = message;
        console.log('[AgentforceFlowContainer] Received LMS message:', eventType, 'showFlow:', this._showFlow);

        if (eventType === 'SESSION_STARTED') {
            this._handleSessionStarted(sessionId, data);
        } else if (eventType === 'WINDOW_MAXIMIZED' && !this._showFlow) {
            // Fallback: trigger flow on window maximize if not already showing
            // This handles resumed conversations where SESSION_STARTED doesn't fire
            console.log('[AgentforceFlowContainer] WINDOW_MAXIMIZED fallback - triggering flow');
            this._handleSessionStarted(sessionId, data);
        }
    }

    async _handleSessionStarted(sessionId, data) {
        let parsedData = {};
        try {
            parsedData = typeof data === 'string' ? JSON.parse(data) : (data || {});
        } catch (e) {
            console.error('[AgentforceFlowContainer] Error parsing SESSION_STARTED data:', e);
            parsedData = {};
        }

        // Get conversationIdentifier (UUID) from the event
        const conversationIdentifier = parsedData.conversationId || sessionId;
        console.log('[AgentforceFlowContainer] Session started, conversationIdentifier:', conversationIdentifier);

        if (!this.flowApiName) {
            console.warn('[AgentforceFlowContainer] No flowApiName configured, cannot render flow');
            return;
        }

        // Resolve the real MessagingSession ID from the conversation identifier
        await this._resolveAndRenderFlow(conversationIdentifier, sessionId);
    }

    /**
     * Resolve the MessagingSession ID from conversation identifier and render the flow
     */
    async _resolveAndRenderFlow(conversationIdentifier, sessionId) {
        let messagingSessionId = conversationIdentifier;

        // If it's already a Salesforce ID (starts with 0Mw), use it directly
        if (conversationIdentifier && conversationIdentifier.startsWith('0Mw')) {
            console.log('[AgentforceFlowContainer] Already have MessagingSession ID:', conversationIdentifier);
            messagingSessionId = conversationIdentifier;
        } else if (conversationIdentifier) {
            // Call Apex to resolve the UUID to a MessagingSession ID
            console.log('[AgentforceFlowContainer] Resolving MessagingSession ID from:', conversationIdentifier);
            try {
                const resolvedId = await getMessagingSessionId({ conversationIdentifier });
                if (resolvedId) {
                    console.log('[AgentforceFlowContainer] Resolved MessagingSession ID:', resolvedId);
                    messagingSessionId = resolvedId;
                } else {
                    console.warn('[AgentforceFlowContainer] Could not resolve MessagingSession ID, using original:', conversationIdentifier);
                }
            } catch (error) {
                console.error('[AgentforceFlowContainer] Error resolving MessagingSession ID:', error);
            }
        }

        // Store IDs and show the flow
        this._sessionId = sessionId;
        this._conversationId = messagingSessionId;
        this._showFlow = true;
        this._flowFinished = false;

        console.log('[AgentforceFlowContainer] Rendering flow:', this.flowApiName, 'with input:', this.inputVariableName, '=', messagingSessionId);
    }

    // ==================== FLOW EVENT HANDLERS ====================

    handleFlowStatusChange(event) {
        const { status } = event.detail;
        console.log('[AgentforceFlowContainer] Flow status changed:', status);

        if (status === 'FINISHED' || status === 'FINISHED_SCREEN') {
            this._handleFlowCompleted();
        } else if (status === 'ERROR') {
            console.error('[AgentforceFlowContainer] Flow encountered an error');
        }
    }

    _handleFlowCompleted() {
        if (this._flowFinished) {
            return; // Prevent duplicate handling
        }
        this._flowFinished = true;

        console.log('[AgentforceFlowContainer] Flow completed, publishing FLOW_COMPLETED event');

        // Publish FLOW_COMPLETED event via LMS
        const message = {
            sessionId: this._sessionId,
            eventType: 'FLOW_COMPLETED',
            timestamp: Date.now(),
            data: JSON.stringify({
                flowApiName: this.flowApiName,
                conversationId: this._conversationId,
                sendMessage: this.sendCompletionMessage,
                completionMessage: this.completionMessage
            })
        };

        try {
            publish(this.messageContext, AGENTFORCE_SESSION_CHANNEL, message);
            console.log('[AgentforceFlowContainer] FLOW_COMPLETED event published');
        } catch (error) {
            console.error('[AgentforceFlowContainer] Error publishing FLOW_COMPLETED:', error);
        }
    }
}

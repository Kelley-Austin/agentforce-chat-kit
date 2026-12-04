import { LightningElement, wire } from 'lwc';
import { publish, MessageContext } from 'lightning/messageService';
import getUserContext from '@salesforce/apex/ESDUserContextController.getUserContext';
import updateMessagingSession from '@salesforce/apex/ESDUserContextController.updateMessagingSession';
import USER_CONTEXT_CHANNEL from '@salesforce/messageChannel/UserContextChannel__c';

// onEmbeddedMessagingSessionStatusUpdate's entryPayload carries sessionStatus/
// sessionStatusPrev/sessionEndedByRole, not a session identifier - there's no
// "sessionId" in it, so extractSessionId() always failed silently. Conversation
// ID is what MessagingSession.ConversationId actually matches against, and
// onEmbeddedMessagingConversationOpened reliably provides it directly.
const CONVERSATION_OPENED_EVENT = 'onEmbeddedMessagingConversationOpened';

export default class EsdUserContextCapture extends LightningElement {
    @wire(MessageContext)
    messageContext;

    userContext;
    updatedSessionIds = new Set();

    connectedCallback() {
        this.captureAndPublish();
        window.addEventListener(CONVERSATION_OPENED_EVENT, this.handleConversationOpened);
    }

    disconnectedCallback() {
        window.removeEventListener(CONVERSATION_OPENED_EVENT, this.handleConversationOpened);
    }

    async captureAndPublish() {
        let payload;
        // eslint-disable-next-line no-console
        console.time('[ESD Timing] getUserContext Apex call');
        try {
            const context = await getUserContext();
            // eslint-disable-next-line no-console
            console.timeEnd('[ESD Timing] getUserContext Apex call');
            payload = { ...context };
            // eslint-disable-next-line no-console
            console.log('[ESD DEBUG] getUserContext returned', JSON.stringify(payload));
        } catch (error) {
            // eslint-disable-next-line no-console
            console.timeEnd('[ESD Timing] getUserContext Apex call');
            payload = {
                userId: null,
                contactId: null,
                communityMemberType: null
            };
            // eslint-disable-next-line no-console
            console.error('ESD user context capture failed', error);
        }
        this.userContext = payload;

        // eslint-disable-next-line no-console
        console.log('[ESD DEBUG] publishing to UserContextChannel', JSON.stringify(payload));
        publish(this.messageContext, USER_CONTEXT_CHANNEL, payload);

        window.ESD_USER_CONTEXT = payload;
        window.dispatchEvent(new CustomEvent('ESDUserContextReady', { detail: payload }));

        // A conversation that opened while getUserContext() was still in flight
        if (this.pendingConversationId) {
            const conversationId = this.pendingConversationId;
            this.pendingConversationId = null;
            // eslint-disable-next-line no-console
            console.log('[ESD DEBUG] processing conversation deferred until user context was ready', conversationId);
            this.updateSessionForConversation(conversationId);
        }
    }

    handleConversationOpened = (event) => {
        const conversationId = event?.detail?.conversationId;
        if (!conversationId || this.updatedSessionIds.has(conversationId)) {
            return;
        }
        if (!this.userContext) {
            // The conversation can open before getUserContext() returns (e.g. a search
            // auto-starts the chat right as the page loads). Dropping it here left the
            // MessagingSession blank for good - park it and let captureAndPublish()
            // process it once the context arrives.
            // eslint-disable-next-line no-console
            console.log('[ESD DEBUG] conversation opened before user context was ready - deferring', conversationId);
            this.pendingConversationId = conversationId;
            return;
        }
        this.updateSessionForConversation(conversationId);
    };

    updateSessionForConversation(conversationId) {
        if (this.updatedSessionIds.has(conversationId)) {
            return;
        }
        this.updatedSessionIds.add(conversationId);

        // eslint-disable-next-line no-console
        console.log('[ESD DEBUG] updating MessagingSession for conversation', conversationId, JSON.stringify(this.userContext));
        updateMessagingSession({
            sessionId: conversationId,
            userId: this.userContext.userId,
            contactId: this.userContext.contactId,
            communityMemberType: this.userContext.communityMemberType,
            contactName: this.userContext.contactName
        }).catch((error) => {
            this.updatedSessionIds.delete(conversationId);
            // eslint-disable-next-line no-console
            console.error('[ESD DEBUG] updateMessagingSession failed', error);
        });
    }
}
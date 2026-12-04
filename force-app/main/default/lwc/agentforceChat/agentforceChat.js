import { LightningElement, api, wire } from 'lwc';
import { publish, subscribe, unsubscribe, MessageContext } from 'lightning/messageService';
import AGENTFORCE_SESSION_CHANNEL from '@salesforce/messageChannel/AgentforceSessionChannel__c';
import { getRecord, getFieldValue } from 'lightning/uiRecordApi';
import USER_ID from '@salesforce/user/Id';
import USER_EMAIL_FIELD from '@salesforce/schema/User.Email';
// Note: The __c suffix is required in the import path even though the file is named without it

/**
 * @description Agentforce Chat - Core Component
 * Initializes Salesforce Embedded Service Deployment (Enhanced Web V2).
 *
 * ARCHITECTURE:
 * - This component handles the Embedded Service initialization
 * - If an agentforceChatInlineContainer exists, the chat UI is projected into it
 * - If no container exists, the chat appears as a floating FAB
 *
 * SETUP REQUIRED:
 * 1. Add the Embedded Service Deployment code snippet to Experience Builder Head Markup
 * 2. MODIFY the snippet to NOT auto-call init() - remove or comment out the init() call
 * 3. Place this component on your page (can be hidden/minimal)
 * 4. Optionally place agentforceChatInlineContainer where you want inline chat
 * 5. Configure via CPE with your Org ID, Deployment Name, Site URL, and SCRT URL
 */

// Height of the "Powered by" strip reserved at the bottom of the inline container.
// Must match .agentforce-powered-by height in agentforceChatInlineContainer.css.
const POWERED_BY_FOOTER_HEIGHT = 22;

export default class AgentforceChat extends LightningElement {
    // Use Light DOM for compatibility
    static renderMode = 'light';

    // ==================== CPE CONFIGURATION ====================

    _configJson = '';

    @api
    get configJson() {
        return this._configJson;
    }

    set configJson(val) {
        this._configJson = val;
        this._configApplied = false;
        this._applyConfigJson();
    }

    // Deployment Configuration
    @api orgId = '';
    @api deploymentDeveloperName = '';
    @api siteUrl = '';
    @api scrtUrl = '';

    // Pre-chat prefill — field API name on the pre-chat form to auto-fill with
    // the running user's email. Default 'Email'. Can be overridden via configJson
    // (`prechatEmailFieldName`). If set and the user is authenticated, we call
    // embeddedservice_bootstrap.prechatAPI.setHiddenPrechatFields({ [name]: email })
    // so a Hidden+Required Email field can be satisfied without showing the form.
    _prechatEmailFieldName = 'Email';

    // ==================== LMS MESSAGE CONTEXT ====================

    @wire(MessageContext)
    messageContext;

    // ==================== RUNNING USER (for pre-chat prefill) ====================

    @wire(getRecord, { recordId: USER_ID, fields: [USER_EMAIL_FIELD] })
    _userRecord;

    get _runningUserEmail() {
        return getFieldValue(this._userRecord?.data, USER_EMAIL_FIELD) || null;
    }

    // ==================== INTERNAL STATE ====================

    _configApplied = false;
    _bootstrapInitialized = false;
    _checkAttempts = 0;
    _maxCheckAttempts = 200;
    _messagingReadyHandler = null;
    _chatStartHandler = null;
    _conversationStartHandler = null;
    _navigationHandler = null;
    _pendingMessage = null;
    _projectionAttempts = 0;
    _projectionComplete = false;
    _messageSent = false;
    _sendInProgress = false;
    // Set when our pending message comes back as a server-transcribed EndUser
    // entry (see _watchForAgentGreeting) - stops the retry loop resending it
    _lastSentMessage = null;
    _lastSentAt = null;
    // While set (timestamp), onEmbeddedMessagingConversationClosed came from our own
    // clearSession(true) for a new search and must not flag the conversation as ended
    _clearingForNewSearchUntil = 0;
    // When sendTextMessage was last called - spaces out resends of an unconfirmed message
    _lastSendAttemptAt = 0;
    // How many times the current question was handed to sendTextMessage (max 2)
    _sendCallsForCurrentQuestion = 0;
    _lastUrl = null;
    _containerElement = null;
    _navigationCheckTimeout = null;
    _navigationCheckCount = 0;
    _apiReady = false;
    _queuedChatStart = null;
    _messageToRetryAfterReinit = null;
    _reinitRetryCount = 0;
    _minimizeObserver = null;
    _inFabModeOverride = false;
    _greetingWatcherActive = false;

    // Activity tracking state
    _sessionId = null;
    _conversationId = null; // Real Salesforce conversation ID from Embedded Service
    _messageCount = 0;
    _embeddedEventHandlers = {};
    _lmsSubscription = null;
    // Track if conversation has ended - use getter/setter to persist in sessionStorage
    // This survives SPA navigation where component reconnects
    get _conversationEnded() {
        return sessionStorage.getItem('agentforce_conversation_ended') === 'true';
    }
    set _conversationEnded(value) {
        if (value) {
            sessionStorage.setItem('agentforce_conversation_ended', 'true');
        } else {
            sessionStorage.removeItem('agentforce_conversation_ended');
        }
    }

    // ==================== COMPUTED PROPERTIES ====================

    get hasRequiredConfig() {
        return this.orgId && this.deploymentDeveloperName && this.siteUrl && this.scrtUrl;
    }

    /**
     * Check if an inline container component exists AND is visible on the page
     * In Experience Cloud SPA, components may stay registered even when not visible
     */
    get hasInlineContainer() {
        const container = window.__agentforceChatInlineContainer;
        if (!container) {
            return false;
        }

        // Check if the container element is actually in the DOM and visible
        const element = container.element || document.getElementById(container.id);
        if (!element) {
            return false;
        }

        // Check if element is connected to DOM
        if (!element.isConnected) {
            return false;
        }

        // Check if element has dimensions (not collapsed)
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
            return false;
        }

        // Walk up the DOM tree to check if ANY parent is hidden
        // Experience Cloud SPA hides pages by hiding parent containers
        let current = element;
        while (current && current !== document.body) {
            const style = window.getComputedStyle(current);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
                return false;
            }
            // Also check for common SPA hiding patterns
            if (current.hasAttribute('hidden') || current.classList.contains('slds-hide')) {
                return false;
            }
            current = current.parentElement;
        }

        // Final check: is the element actually visible in viewport or at least rendered?
        // An element with rect but off-screen is still "on this page"
        // But if rect.top is extremely large negative, page might have scrolled away
        if (rect.bottom < -5000 || rect.top > 10000) {
            return false;
        }

        return true;
    }

    // ==================== LIFECYCLE ====================

    connectedCallback() {
        // Guard against duplicate registration: the theme layout places this
        // component twice (confirmed via the site's page metadata), so without
        // this check two live instances each register their own 'chatstart'
        // listener and independently process the same event - sending the
        // same message to the agent twice (and each instance separately
        // racing to load/init the SDK, which also slows down first load).
        // First-to-connect keeps the registration; later instances become
        // no-ops. This is separate from (and does not reintroduce) the
        // window.__agentforceBootstrapInitCalled guard that used to block
        // bootstrap.init() from ever being retried after the widget's DOM was
        // lost - that one stays removed.
        const existingCoreInstance = window.__agentforceChatCoreInstance;
        if (existingCoreInstance?.hostElement && existingCoreInstance.hostElement !== this && existingCoreInstance.hostElement.isConnected) {
            console.log('[AgentforceChat] Another live core instance is already registered - skipping duplicate registration');
            this._isDuplicateCoreInstance = true;
            return;
        }
        window.__agentforceChatCoreInstance = {
            hostElement: this,
            // Narrow, direct hook for agentforceChatInlineContainer to force
            // a reposition of the projected chat after it shows/hides its
            // wrapper (see _updateChatPosition/_projectChatToContainer).
            // Deliberately NOT a broadcast 'resize'/'scroll' window event -
            // that was tried and broke chat loading entirely because it also
            // reaches the Embedded Service bootstrap SDK's own internal
            // resize handling. This only re-runs our own positioning code.
            updatePosition: () => this._updateChatPosition()
        };

        this._applyConfigJson();

        // TEMPORARY DIAGNOSTIC (remove once the correct "message received" event is confirmed):
        // _watchForAgentGreeting relies on 'onEmbeddedMessageSent' to detect the agent's reply,
        // but SSE inspection shows real CONVERSATION_MESSAGE/typing-indicator entries arriving
        // from the bot while that listener stays silent - suggesting 'onEmbeddedMessageSent'
        // only fires for the end user's own outbound send, never for inbound bot messages.
        // Patch window.dispatchEvent once (survives SPA reconnects) to log every
        // EmbeddedMessaging-related CustomEvent so we can see, on a real repro, exactly which
        // event name and payload shape carries the bot's incoming message.
        if (!window.__agentforceEventSnifferInstalled) {
            window.__agentforceEventSnifferInstalled = true;
            const originalDispatchEvent = window.dispatchEvent.bind(window);
            window.dispatchEvent = function patchedDispatchEvent(event) {
                if (event?.type && /embeddedmessag/i.test(event.type)) {
                    console.log('[AgentforceChat DIAG]', event.type, event.detail);
                }
                return originalDispatchEvent(event);
            };
            console.log('[AgentforceChat DIAG] Event sniffer installed - watch for "[AgentforceChat DIAG]" logs during a repro');
        }

        // Listen for chatstart event from inline container
        this._chatStartHandler = this._handleChatStart.bind(this);
        document.addEventListener('chatstart', this._chatStartHandler);

        // Listen for projection request from inline container (when it detects active conversation)
        this._projectChatHandler = this._handleProjectChatRequest.bind(this);
        document.addEventListener('agentforceProjectChat', this._projectChatHandler);

        // Listen for SPA navigation to re-evaluate FAB visibility
        this._setupNavigationListener();

        // Subscribe to LMS for flow completion events
        this._subscribeToLMS();

        console.log('[AgentforceChat] Core component connected at URL:', window.location.href);
        console.log('[AgentforceChat] hasInlineContainer:', this.hasInlineContainer);
        console.log('[AgentforceChat] window.__agentforceChatInlineContainer:', window.__agentforceChatInlineContainer);
        console.log('[AgentforceChat] Session state - sessionId:', this._sessionId, 'messageCount:', this._messageCount);
    }

    renderedCallback() {
        if (this._isDuplicateCoreInstance || this._bootstrapInitialized || !this.hasRequiredConfig) {
            return;
        }

        if (!this._loadTimerStarted) {
            this._loadTimerStarted = true;
            console.time('[AgentforceChat Timing] total load (render -> ready)');
        }

        this._scheduleDeferredInit();
    }

    /**
     * This component lives in the theme layout, so it renders on every page of the site -
     * loading the ~1MB bootstrap.min.js and calling bootstrap.init() unconditionally on every
     * page view (previously done via a flat 100ms setTimeout here) competes with each page's
     * own load for bandwidth/main-thread time even when the visitor never opens chat, and made
     * our own load timing measurements span whatever the visitor was doing before they opened
     * chat rather than actual SDK boot time.
     *
     * Defer the real bootstrap load until a genuine intent signal instead: the 'chatstart'
     * event (dispatched by the inline container's search-query auto-detect, or by the welcome
     * screen when the user submits a message) already exists for this exact purpose. If neither
     * fires, fall back to loading anyway after a few seconds so the floating FAB still shows up
     * for pages with no inline container. _handleChatStart() already queues a chatstart that
     * arrives before the API is ready (this._queuedChatStart), so this doesn't require any
     * change to the readiness/queueing logic itself.
     */
    _scheduleDeferredInit() {
        if (this._deferredInitScheduled) {
            return;
        }
        this._deferredInitScheduled = true;

        const start = () => {
            if (this._deferredInitStarted) {
                return;
            }
            this._deferredInitStarted = true;
            this._removeDeferredInitIntentListeners();
            this._waitForBootstrapAndInit();
        };

        this._deferredInitChatStartHandler = start;
        document.addEventListener('chatstart', start, { once: true });

        // Earlier intent signal than chatstart: the user hovering, focusing, or
        // touching anything inside the inline container almost always precedes a
        // send, so start SDK boot then - it runs while they type instead of
        // inside the loading screen after they hit Enter.
        this._deferredInitIntentHandler = (evt) => {
            const el = window.__agentforceChatInlineContainer?.element;
            if (el && evt.target instanceof Node && el.contains(evt.target)) {
                start();
            }
        };
        document.addEventListener('pointerover', this._deferredInitIntentHandler, { passive: true });
        document.addEventListener('touchstart', this._deferredInitIntentHandler, { passive: true });
        document.addEventListener('focusin', this._deferredInitIntentHandler);

        // Warm the ~1MB bootstrap download at browser idle, low priority. The 3s
        // fallback below executes the script on every page anyway, so the bytes are
        // spent regardless - preloading just moves the download off the chat-start
        // critical path without competing with the page's own initial load.
        if (typeof window.requestIdleCallback === 'function') {
            this._preloadIdleCallbackId = window.requestIdleCallback(() => this._preloadBootstrapScript());
        } else {
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            this._preloadFallbackTimeout = setTimeout(() => this._preloadBootstrapScript(), 1000);
        }

        // The flat 3s fallback used to call start() unconditionally on every
        // page, specifically so the floating FAB still shows up on pages with
        // no inline container. But on this Experience Cloud Aura site, that
        // speculative bootstrap.init() call creates #embedded-messaging on a
        // page the visitor is only passing through (e.g. Home, before they
        // search). That widget is then found by _initializeChat()'s
        // "existing chat" fast path on the real search page and gets reused
        // instead of a fresh init - but it turns out to not actually be
        // ready to send/receive for the new page's conversation, so
        // sendTextMessage keeps rejecting until the 15-retry/60s greeting
        // watcher gives up and _attemptReInit() finally does a real
        // bootstrap.init() - confirmed via testing: total load time measured
        // ~76s this way, nearly all of it wasted retrying the stale widget
        // before falling back to the thing that actually works.
        //
        // Only let the fallback fire unconditionally once a container exists
        // on the current page (a real signal this page is meant for chat, not
        // just being passed through) - otherwise keep checking rather than
        // guessing, so bootstrap.init() only ever runs in the context of a
        // page that's actually going to use it. Genuine intent (chatstart /
        // hover / touch / focus) still starts immediately regardless,
        // unchanged from before.
        const maybeStartFallback = () => {
            if (this.hasInlineContainer) {
                start();
                return;
            }
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            this._deferredInitTimeout = setTimeout(maybeStartFallback, 500);
        };
        // Was 3000ms. Check right away: on the search page the container is the
        // signal this page will use the chat, so start loading the SDK immediately
        // instead of waiting (pages without a container still never init - the
        // check keeps polling every 1s and only starts once a container exists).
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        this._deferredInitTimeout = setTimeout(maybeStartFallback, 0);
    }

    _removeDeferredInitIntentListeners() {
        if (this._deferredInitIntentHandler) {
            document.removeEventListener('pointerover', this._deferredInitIntentHandler);
            document.removeEventListener('touchstart', this._deferredInitIntentHandler);
            document.removeEventListener('focusin', this._deferredInitIntentHandler);
            this._deferredInitIntentHandler = null;
        }
    }

    /**
     * Inject a low-priority preload for bootstrap.min.js so the download is (mostly)
     * done by the time _loadBootstrapScript() appends the real script tag.
     */
    _preloadBootstrapScript() {
        if (!this.siteUrl ||
            document.getElementById('agentforce-bootstrap-preload') ||
            document.querySelector('script[src*="bootstrap.min.js"]')) {
            return;
        }
        const link = document.createElement('link');
        link.id = 'agentforce-bootstrap-preload';
        link.rel = 'preload';
        link.as = 'script';
        link.fetchPriority = 'low';
        link.href = `${this.siteUrl}/assets/js/bootstrap.min.js`;
        document.head.appendChild(link);
    }

    disconnectedCallback() {
        // A duplicate instance never registered anything - nothing to clean up.
        if (this._isDuplicateCoreInstance) {
            return;
        }
        if (window.__agentforceChatCoreInstance?.hostElement === this) {
            window.__agentforceChatCoreInstance = null;
        }

        // Clean up event listeners
        if (this._deferredInitChatStartHandler) {
            document.removeEventListener('chatstart', this._deferredInitChatStartHandler);
            this._deferredInitChatStartHandler = null;
        }
        if (this._deferredInitTimeout) {
            clearTimeout(this._deferredInitTimeout);
            this._deferredInitTimeout = null;
        }
        this._removeDeferredInitIntentListeners();
        if (this._preloadIdleCallbackId && typeof window.cancelIdleCallback === 'function') {
            window.cancelIdleCallback(this._preloadIdleCallbackId);
            this._preloadIdleCallbackId = null;
        }
        if (this._preloadFallbackTimeout) {
            clearTimeout(this._preloadFallbackTimeout);
            this._preloadFallbackTimeout = null;
        }
        // Allow a reconnect of this instance to schedule deferred init again -
        // its chatstart listener and 3s fallback were just torn down above, so
        // leaving this flag set would strand the component with no init path.
        this._deferredInitScheduled = false;
        if (this._messagingReadyHandler) {
            window.removeEventListener('onEmbeddedMessagingReady', this._messagingReadyHandler);
            this._messagingReadyHandler = null;
        }
        if (this._chatStartHandler) {
            document.removeEventListener('chatstart', this._chatStartHandler);
            this._chatStartHandler = null;
        }
        if (this._projectChatHandler) {
            document.removeEventListener('agentforceProjectChat', this._projectChatHandler);
            this._projectChatHandler = null;
        }
        if (this._conversationStartHandler) {
            window.removeEventListener('onEmbeddedMessagingConversationStarted', this._conversationStartHandler);
            this._conversationStartHandler = null;
        }
        if (this._navigationHandler) {
            window.removeEventListener('popstate', this._navigationHandler);
            this._navigationHandler = null;
        }
        if (this._navigationInterval) {
            clearInterval(this._navigationInterval);
            this._navigationInterval = null;
        }
        if (this._navigationCheckTimeout) {
            clearTimeout(this._navigationCheckTimeout);
            this._navigationCheckTimeout = null;
        }
        if (this._minimizeObserver) {
            this._minimizeObserver.disconnect();
            this._minimizeObserver = null;
        }
        // Clean up activity event listeners
        this._cleanupActivityEventListeners();
        // Unsubscribe from LMS
        if (this._lmsSubscription) {
            unsubscribe(this._lmsSubscription);
            this._lmsSubscription = null;
        }
        this._bootstrapInitialized = false;
    }

    // ==================== NAVIGATION HANDLING ====================

    /**
     * Set up listener for SPA navigation to re-evaluate FAB visibility
     */
    _setupNavigationListener() {
        this._lastUrl = window.location.href;
        console.log('[AgentforceChat] Setting up navigation listener, initial URL:', this._lastUrl);

        // Listen for browser back/forward
        this._navigationHandler = () => {
            this._handleNavigation();
        };
        window.addEventListener('popstate', this._navigationHandler);

        // Also poll for URL changes (handles programmatic navigation)
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        this._navigationInterval = setInterval(() => {
            const currentUrl = window.location.href;
            if (currentUrl !== this._lastUrl) {
                console.log('[AgentforceChat] URL change detected:', this._lastUrl, '->', currentUrl);
                this._lastUrl = currentUrl;
                this._handleNavigation();
            }
        }, 500);
    }

    /**
     * Handle navigation - re-evaluate chat position (inline or FAB)
     * Uses multiple checks to handle Experience Cloud SPA timing
     */
    _handleNavigation() {
        console.log('[AgentforceChat] Navigation detected, re-evaluating chat position');

        // Clear any pending navigation checks
        if (this._navigationCheckTimeout) {
            clearTimeout(this._navigationCheckTimeout);
        }

        // Reset FAB mode override on navigation - allows returning to inline mode
        this._inFabModeOverride = false;

        // Always reset projection state on navigation
        // The container element changes between pages (different LWC instances)
        // This ensures we re-project with the correct container reference
        this._containerElement = null;
        this._projectionComplete = false;
        this._projectionAttempts = 0;

        // Restore container visibility if it was hidden by FAB switch
        const container = window.__agentforceChatInlineContainer;
        if (container?.element && container.element.style.display === 'none') {
            container.element.style.display = '';
            console.log('[AgentforceChat] Restored inline container visibility');
        }

        // Hide right away so a projected chat doesn't float over the new page while
        // we wait to see whether it has a container; the checks below un-hide it
        // as soon as one is found.
        this._hideChatOnThisPage();

        // Check multiple times to handle LWC lifecycle timing
        this._navigationCheckCount = 0;
        this._performNavigationCheck();
    }

    /**
     * Perform a navigation check with retry logic
     */
    _performNavigationCheck() {
        this._navigationCheckCount++;
        const hasContainer = this.hasInlineContainer;
        const hasActiveConvo = this._hasActiveConversation();

        console.log(`[AgentforceChat] Navigation check #${this._navigationCheckCount}:`, {
            hasInlineContainer: hasContainer,
            hasActiveConversation: hasActiveConvo,
            projectionComplete: this._projectionComplete,
            sessionId: this._sessionId,
            messageCount: this._messageCount
        });

        // If container found, hide FAB and project chat if active
        if (hasContainer) {
            this._updateFabVisibility(true);

            // If there's an active conversation, project it into the container
            // Projection state was already reset in _handleNavigation()
            if (hasActiveConvo && !this._projectionComplete) {
                console.log('[AgentforceChat] Active conversation detected, projecting into inline container');

                // Hide the inline container's welcome screen
                const container = window.__agentforceChatInlineContainer;
                console.log('[AgentforceChat] Container reference:', container?.id, 'hideWelcome:', !!container?.hideWelcome);
                if (container?.hideWelcome) {
                    container.hideWelcome();
                    console.log('[AgentforceChat] Called hideWelcome()');
                }

                // Project the active chat into the container
                this._projectChatToContainer();

                // If chat is minimized (FAB mode), auto-maximize it for inline display
                const embeddedMessaging = document.getElementById('embedded-messaging');
                const iframe = embeddedMessaging?.querySelector('iframe');
                const isMaximized = iframe?.classList.contains('isMaximized');
                if (!isMaximized) {
                    const utilAPI = window.embeddedservice_bootstrap?.utilAPI;
                    if (utilAPI?.launchChat) {
                        console.log('[AgentforceChat] Chat is minimized, auto-maximizing for inline display');
                        Promise.resolve(utilAPI.launchChat()).catch((error) => {
                            console.warn('[AgentforceChat] Auto-maximize launchChat() rejected:', error);
                        });
                    }
                }
            }
        }
        // Only show FAB (cleanup inline styles) after final check confirms no container
        else if (this._navigationCheckCount >= 4) {
            console.log('[AgentforceChat] Final check - no container found, showing FAB');
            this._updateFabVisibility(false);
        }

        // Retry a few times to catch late-registering containers
        // Experience Cloud SPA can have variable timing
        if (this._navigationCheckCount < 4) {
            const delay = this._navigationCheckCount === 1 ? 300 : 600;
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            this._navigationCheckTimeout = setTimeout(() => {
                this._performNavigationCheck();
            }, delay);
        }
    }

    /**
     * Check if there's an active conversation that should be preserved
     */
    _hasActiveConversation() {
        // Check 1: Session ID exists (conversation was started)
        if (this._sessionId) {
            console.log('[AgentforceChat] Active conversation: sessionId exists');
            return true;
        }

        // Check 2: Messages have been exchanged
        if (this._messageCount > 0) {
            console.log('[AgentforceChat] Active conversation: messageCount > 0');
            return true;
        }

        // Check 3: Chat iframe is maximized (visible)
        const embeddedMessaging = document.getElementById('embedded-messaging');
        if (embeddedMessaging) {
            let iframe = embeddedMessaging.querySelector('iframe[name="embeddedMessagingFrame"]');
            if (!iframe) {
                iframe = embeddedMessaging.querySelector('iframe');
            }
            if (iframe?.classList.contains('isMaximized')) {
                console.log('[AgentforceChat] Active conversation: iframe is maximized');
                return true;
            }
        }

        return false;
    }

    /**
     * Update FAB visibility based on whether inline container exists
     */
    _updateFabVisibility(hasContainer) {
        if (hasContainer) {
            // Hide the FAB
            console.log('[AgentforceChat] Hiding FAB (inline container present)');
            this._showChatOnThisPage();
            this._hideFabButton();
            this._injectInitialHidingStyles();
        } else if (this._isOnSearchPage()) {
            // The search page always has the container - if we can't see it, it's just
            // not laid out yet. Don't tear down a projection that belongs here.
            console.log('[AgentforceChat] On search page but container not ready - keeping chat as is');
        } else {
            // Pages without the inline container (everything except search) get no
            // chat at all - no FAB, no floating window. Remove the inline-mode styles
            // first so a projected chat doesn't stay pinned to the old container's rect.
            console.log('[AgentforceChat] No inline container - hiding chat on this page');
            this._cleanupInlineStyles();
            this._hideChatOnThisPage();
        }
    }

    /**
     * Hide the whole chat (FAB + window) on a page that has no inline container.
     * Uses opacity 0.01 instead of display:none/visibility:hidden for the same reason
     * as _hideFabButton: hiding the container outright pauses the iframe and breaks the
     * Embedded Service SSE session, so an ongoing conversation wouldn't survive the
     * trip back to the search page.
     */
    _hideChatOnThisPage() {
        // Never hide on the search page, even if the container isn't laid out yet -
        // decided by URL so SPA render timing can't hide a chat that belongs here.
        if (this._isOnSearchPage()) {
            this._showChatOnThisPage();
            return;
        }

        const styleId = 'agentforce-hide-chat-page-styles';
        if (document.getElementById(styleId)) {
            return;
        }

        const styles = document.createElement('style');
        styles.id = styleId;
        styles.textContent = `
            #embedded-messaging,
            #embedded-messaging * {
                opacity: 0.01 !important;
                pointer-events: none !important;
            }

            #embedded-messaging > button,
            #embedded-messaging button[class*="embeddedMessaging"],
            #embedded-messaging [class*="embeddedMessagingFabButton"] {
                display: none !important;
            }
        `;
        document.head.appendChild(styles);
        console.log('[AgentforceChat] Injected page-level chat hiding styles');
    }

    /**
     * Whether the current URL is the search page (the only page that shows the chat).
     */
    _isOnSearchPage() {
        const searchPagePath = window.__agentforceChatInlineContainer?.searchConfig?.searchPagePath
            || window.__agentforceChatDesignTokens?.searchPagePath
            || '/global-search';
        return window.location.pathname.includes(searchPagePath);
    }

    /**
     * Undo _hideChatOnThisPage() once we're back on a page with the inline container.
     */
    _showChatOnThisPage() {
        const style = document.getElementById('agentforce-hide-chat-page-styles');
        if (style) {
            style.remove();
            console.log('[AgentforceChat] Removed page-level chat hiding styles');
        }
    }

    /**
     * Remove all inline-mode styles and reset to FAB mode
     */
    _cleanupInlineStyles() {
        const styleIds = [
            'agentforce-hide-fab-styles',
            'agentforce-initial-hiding-styles',
            'agentforce-projection-styles'
        ];

        styleIds.forEach(id => {
            const style = document.getElementById(id);
            if (style) {
                style.remove();
                console.log(`[AgentforceChat] Removed ${id}`);
            }
        });

        // Reset embedded-messaging element to FAB defaults
        const embeddedMessaging = document.getElementById('embedded-messaging');
        if (embeddedMessaging) {
            embeddedMessaging.classList.remove('projected-inline', 'show-chat');

            // Clear ALL inline styles to reset to default FAB positioning
            // Don't set visibility - let CSS rules control that
            embeddedMessaging.style.cssText = '';

            console.log('[AgentforceChat] Reset embedded-messaging element to FAB mode');
        }

        // Clear container reference
        this._containerElement = null;
        this._projectionComplete = false;
        this._projectionAttempts = 0;
    }

    // ==================== CONFIGURATION ====================

    _applyConfigJson() {
        if (this._configApplied || !this.configJson) {
            return;
        }

        try {
            const config = typeof this.configJson === 'string'
                ? JSON.parse(this.configJson)
                : this.configJson;

            if (config.orgId !== undefined) this.orgId = config.orgId;
            if (config.deploymentDeveloperName !== undefined) this.deploymentDeveloperName = config.deploymentDeveloperName;
            if (config.siteUrl !== undefined) this.siteUrl = config.siteUrl;
            if (config.scrtUrl !== undefined) this.scrtUrl = config.scrtUrl;
            if (config.prechatEmailFieldName) this._prechatEmailFieldName = config.prechatEmailFieldName;

            // Share design tokens globally for inline container to use
            this._shareDesignTokens(config);

            this._configApplied = true;
        } catch (e) {
            console.error('[AgentforceChat] Failed to parse configJson:', e);
        }
    }

    /**
     * Share design tokens globally so inline container can apply them
     */
    _shareDesignTokens(config) {
        window.__agentforceChatDesignTokens = {
            // Welcome screen
            gradientStartColor: config.gradientStartColor,
            gradientMidColor: config.gradientMidColor,
            gradientEndColor: config.gradientEndColor,
            welcomeTitle: config.welcomeTitle,
            welcomeTitleColor: config.welcomeTitleColor,
            calloutWord: config.calloutWord,
            calloutColor: config.calloutColor,
            calloutBold: config.calloutBold,
            calloutItalic: config.calloutItalic,
            calloutFontWeight: config.calloutFontWeight,
            welcomeMessage: config.welcomeMessage,
            // Branding
            agentPrimaryColor: config.agentPrimaryColor,
            sendButtonColor: config.sendButtonColor,
            // Display
            height: config.height,
            widthPercent: config.widthPercent,
            // Search/conditional
            autoDetectSearchQuery: config.enableConditionalDisplay,
            searchPagePath: config.conditionalPathPattern,
            searchQueryParam: config.conditionalQueryParam,
            searchStartsNewChat: config.searchStartsNewChat !== false // Default true
        };

        console.log('[AgentforceChat] Shared design tokens:', window.__agentforceChatDesignTokens);

        // Dispatch event for any listening components
        window.dispatchEvent(new CustomEvent('agentforceDesignTokensReady', {
            detail: window.__agentforceChatDesignTokens
        }));
    }

    // ==================== BOOTSTRAP INITIALIZATION ====================

    _waitForBootstrapAndInit() {
        if (this._bootstrapInitialized) {
            return;
        }

        if (window.embeddedservice_bootstrap) {
            console.log('[AgentforceChat] Bootstrap available, initializing...');
            this._initializeChat();
            return;
        }

        // Load the bootstrap script
        this._loadBootstrapScript();
    }

    _loadBootstrapScript() {
        const existingScript = document.querySelector('script[src*="bootstrap.min.js"]');
        if (existingScript) {
            this._waitForBootstrap();
            return;
        }

        console.log('[AgentforceChat] Loading bootstrap script');
        console.time('[AgentforceChat Timing] bootstrap script download');
        const script = document.createElement('script');
        script.src = `${this.siteUrl}/assets/js/bootstrap.min.js`;
        script.type = 'text/javascript';

        script.onload = () => {
            console.timeEnd('[AgentforceChat Timing] bootstrap script download');
            console.log('[AgentforceChat] Bootstrap script loaded');
            this._initializeChat();
        };

        script.onerror = (error) => {
            console.timeEnd('[AgentforceChat Timing] bootstrap script download');
            console.error('[AgentforceChat] Failed to load bootstrap script:', error);
        };

        document.body.appendChild(script);
    }

    _waitForBootstrap() {
        this._checkAttempts++;

        if (window.embeddedservice_bootstrap) {
            this._initializeChat();
            return;
        }

        if (this._checkAttempts >= this._maxCheckAttempts) {
            console.error('[AgentforceChat] Timeout waiting for bootstrap');
            return;
        }

        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => this._waitForBootstrap(), 100);
    }

    /**
     * Initialize the Embedded Service in floating mode
     * The chat UI will be projected into the inline container if one exists
     */
    _initializeChat() {
        if (this._bootstrapInitialized) {
            return;
        }

        try {
            const bootstrap = window.embeddedservice_bootstrap;
            if (!bootstrap) {
                throw new Error('embeddedservice_bootstrap not available');
            }

            const hasContainer = this.hasInlineContainer;

            // Check if chat is already initialized (persists across SPA navigation)
            // If so, don't call init() again - just set up listeners and project
            const existingChat = document.getElementById('embedded-messaging');
            // Try multiple selectors - iframe name may vary
            let existingIframe = existingChat?.querySelector('iframe[name="embeddedMessagingFrame"]');
            if (!existingIframe) {
                existingIframe = existingChat?.querySelector('iframe');
            }

            console.log('[AgentforceChat] Checking for existing chat:', {
                existingChatElement: !!existingChat,
                existingIframe: !!existingIframe,
                allIframes: existingChat ? existingChat.querySelectorAll('iframe').length : 0,
                iframeNames: existingChat ? Array.from(existingChat.querySelectorAll('iframe')).map(f => f.name || f.id || 'unnamed') : []
            });

            if (existingChat && existingIframe) {
                console.log('[AgentforceChat] Chat already initialized, skipping bootstrap.init()');

                // Set up listeners without re-initializing
                this._setupMessagingReadyListener();
                this._bootstrapInitialized = true;

                // If we have an inline container, project the existing chat
                if (hasContainer) {
                    this._hideFabButton();

                    // Reset projection state to allow fresh projection to NEW container
                    this._containerElement = null;
                    this._projectionComplete = false;
                    this._projectionAttempts = 0;

                    // Remove old projection class so we can re-add with new position
                    existingChat.classList.remove('projected-inline', 'show-chat');

                    // ALWAYS hide welcome and project for FAB→inline or inline→inline navigation
                    // The chat exists and we're on an inline page, so hide welcome immediately
                    const container = window.__agentforceChatInlineContainer;
                    const isMaximized = existingIframe.classList.contains('isMaximized');
                    console.log('[AgentforceChat] Existing chat detected, hiding welcome and projecting');
                    console.log('[AgentforceChat] isMaximized:', isMaximized);

                    if (container?.hideWelcome) {
                        container.hideWelcome();
                    }

                    // Project immediately - position will be set correctly
                    this._projectChatToContainer();

                    // If chat is minimized (FAB mode), auto-maximize it for inline display
                    if (!isMaximized && bootstrap.utilAPI?.launchChat) {
                        console.log('[AgentforceChat] Chat is minimized, auto-maximizing for inline display');
                        // launchChat() returns a Promise that can reject if called before
                        // the SDK's own onEmbeddedMessagingButtonCreated readiness - catch
                        // it so it doesn't surface as an uncaught promise rejection.
                        Promise.resolve(bootstrap.utilAPI.launchChat()).catch((error) => {
                            console.warn('[AgentforceChat] Auto-maximize launchChat() rejected:', error);
                        });
                    }
                } else {
                    // No inline container on this page - clean up inline styles for FAB mode
                    this._cleanupInlineStyles();
                }

                // Trigger ready handler manually since onEmbeddedMessagingReady already fired
                if (bootstrap.utilAPI) {
                    console.log('[AgentforceChat] API already available, triggering ready handler');
                    this._apiReady = true;
                    this._setupConversationStartListener();
                    this._setupActivityEventListeners();
                    this._processQueuedChatStart();
                }

                return;
            }

            console.log('[AgentforceChat] Initializing chat:', {
                hasInlineContainer: hasContainer,
                orgId: this.orgId,
                deployment: this.deploymentDeveloperName
            });

            // CRITICAL: If previous conversation ended, clear Embedded Service storage
            // BEFORE calling bootstrap.init() so it starts fresh.
            // This must happen BEFORE init(), not after, because once init() runs
            // it loads the cached ended conversation state and we can't reset it.
            if (this._conversationEnded) {
                console.log('[AgentforceChat] Previous conversation ended - clearing storage BEFORE init');
                this._clearEmbeddedServiceStoragePreInit();
                this._conversationEnded = false; // Clear our flag too
            }

            // Note: We used to inject hiding styles here for #embedded-messaging
            // before bootstrap.init(), but doing so prevents the iframe's SSE
            // session from opening — even with opacity:0 / off-screen positioning.
            // Whatever Salesforce's bootstrap inspects, a pre-styled parent breaks
            // the session. We now defer all hiding to after onEmbeddedMessagingReady
            // (_hideFabButton), which targets only the FAB element, not the iframe.

            // Configure language
            bootstrap.settings.language = 'en_US';

            // Always use floating mode - we'll project the UI into the container
            // This avoids the SSE connection bug that clears inline mode UI
            console.log('[AgentforceChat] Using floating mode with projection');

            // Set up onEmbeddedMessagingReady listener
            this._setupMessagingReadyListener();

            // Initialize
            const initOptions = { scrt2URL: this.scrtUrl };
            console.log('[AgentforceChat] Calling bootstrap.init()');

            bootstrap.init(
                this.orgId,
                this.deploymentDeveloperName,
                this.siteUrl,
                initOptions
            );

            this._bootstrapInitialized = true;
            console.log('[AgentforceChat] Initialization complete');

        } catch (error) {
            console.error('[AgentforceChat] Initialization error:', error);
        }
    }

    /**
     * Inject styles to hide the floating chat UI initially (before projection)
     */
    _injectInitialHidingStyles() {
        const styleId = 'agentforce-initial-hiding-styles';
        if (document.getElementById(styleId)) {
            return;
        }

        const styles = document.createElement('style');
        styles.id = styleId;
        styles.textContent = `
            /* Hide pre-projection but keep the iframe on-screen so SSE can connect.
               Chrome throttles off-screen iframes, and display:none pauses their
               documents entirely — both block Embedded Service's backend session.
               opacity + pointer-events keeps the iframe rendered and active.
               opacity:0 ALSO triggers Chrome's intensive wakeup throttling for
               cross-origin iframes (timers cut to ~1/min, stretching the LWR
               app's boot from seconds to 40-80s) - 0.01 is imperceptible to the
               eye but keeps the iframe "visible" to the compositor, so it boots
               at full speed. */
            #embedded-messaging:not(.projected-inline) {
                opacity: 0.01 !important;
                pointer-events: none !important;
            }

            /* When projected, hide the FAB button but show the chat.
               :not(iframe) is required - the chat iframe itself gets classes like
               "mode-fab" (e.g. after the SPA recreates the widget on a later search),
               and matching it here display:none's the whole conversation. */
            #embedded-messaging.projected-inline [class*="fab"]:not(iframe),
            #embedded-messaging.projected-inline [class*="Fab"]:not(iframe),
            #embedded-messaging.projected-inline [class*="FAB"]:not(iframe),
            #embedded-messaging.projected-inline [class*="minimized"]:not(iframe),
            #embedded-messaging.projected-inline [class*="Minimized"]:not(iframe),
            #embedded-messaging.projected-inline button[class*="embeddedMessaging"] {
                display: none !important;
            }
        `;
        document.head.appendChild(styles);
        console.log('[AgentforceChat] Injected initial hiding styles');
    }

    /**
     * Silently prefill the pre-chat form with the running user's email.
     * Returns a Promise that resolves when prefill has been attempted —
     * regardless of outcome (applied / guest-skip / api-missing) — so callers
     * can await it before starting a conversation without ever deadlocking.
     *
     * Requires the pre-chat field to be configured as Hidden (and typically
     * Required) in the Embedded Service Deployment — setHiddenPrechatFields
     * only populates hidden fields and will not auto-dismiss a visible form.
     */
    _applyPrechatPrefill() {
        if (this._prechatReady) {
            return this._prechatReady;
        }

        console.time('[AgentforceChat Timing] prechat prefill');
        this._prechatReady = new Promise((resolve) => {
            const finish = (result) => {
                console.timeEnd('[AgentforceChat Timing] prechat prefill');
                resolve(result);
            };

            const bootstrap = window.embeddedservice_bootstrap;
            const prechatAPI = bootstrap?.prechatAPI;
            if (!prechatAPI || typeof prechatAPI.setHiddenPrechatFields !== 'function') {
                console.log('[AgentforceChat] prechatAPI.setHiddenPrechatFields not available; leaving pre-chat form as-is');
                finish({ applied: false, reason: 'api-missing' });
                return;
            }

            const fieldName = this._prechatEmailFieldName;
            const maxAttempts = 20; // ~6s cap
            let attempt = 0;

            const tryApply = () => {
                const email = this._runningUserEmail;
                const wireResolved = !!this._userRecord?.data || !!this._userRecord?.error;

                if (email) {
                    try {
                        prechatAPI.setHiddenPrechatFields({ [fieldName]: email });
                        this._prechatPrefillApplied = true;
                        console.log('[AgentforceChat] Pre-chat prefill applied:', { field: fieldName });
                        finish({ applied: true });
                    } catch (error) {
                        console.warn('[AgentforceChat] Pre-chat prefill failed, form will show:', error);
                        finish({ applied: false, reason: 'error', error });
                    }
                    return;
                }

                // No email yet. Bail fast if the wire has resolved (guest / no Email field).
                if (wireResolved) {
                    console.log('[AgentforceChat] No running-user email (guest / unauthenticated); pre-chat prefill skipped');
                    finish({ applied: false, reason: 'no-email' });
                    return;
                }

                attempt++;
                if (attempt >= maxAttempts) {
                    console.log('[AgentforceChat] User wire did not resolve in time; pre-chat prefill skipped');
                    finish({ applied: false, reason: 'timeout' });
                    return;
                }

                // eslint-disable-next-line @lwc/lwc/no-async-operation
                setTimeout(tryApply, 300);
            };

            tryApply();
        });

        return this._prechatReady;
    }

    /**
     * Set up listener for onEmbeddedMessagingReady event
     */
    _setupMessagingReadyListener() {
        if (this._messagingReadyHandler) {
            window.removeEventListener('onEmbeddedMessagingReady', this._messagingReadyHandler);
        }

        this._messagingReadyHandler = () => {
            console.log('[AgentforceChat] onEmbeddedMessagingReady fired');
            console.log('[AgentforceChat] hasInlineContainer at ready:', this.hasInlineContainer);
            console.timeEnd('[AgentforceChat Timing] total load (render -> ready)');
            console.time('[AgentforceChat Timing] ready -> chat visible (greeting)');

            // Mark API as ready
            this._apiReady = true;

            // Silently prefill the pre-chat form with the running user's email so a
            // Hidden+Required Email pre-chat field can be satisfied without UI.
            this._applyPrechatPrefill();

            // If we have an inline container, hide the FAB but DON'T position yet
            // We'll position when the user starts chatting
            if (this.hasInlineContainer) {
                this._hideFabButton();

                // Check if there's already an active conversation (e.g., from previous page)
                // This handles the case where component was recreated but chat persists
                this._checkAndProjectExistingConversation();
            } else {
                // First load on a page without the container: no chat here. If the
                // container registers late, _projectChatToContainer() un-hides it.
                this._hideChatOnThisPage();
            }

            // Set up conversation start listener to send pending message
            this._setupConversationStartListener();

            // Set up activity event listeners for tracking
            this._setupActivityEventListeners();

            this._processQueuedChatStart();
        };

        window.addEventListener('onEmbeddedMessagingReady', this._messagingReadyHandler);
    }

    /**
     * Resume whatever chat-start work was waiting on API readiness: a chatstart event
     * queued by _handleChatStart() while _apiReady was still false, a message queued for
     * retry after a re-init, or (if neither) auto-detecting a search query on this page.
     * Called both from the real onEmbeddedMessagingReady handler above and from
     * _initializeChat()'s "chat already exists, skip bootstrap.init()" branch - that second
     * path used to set _apiReady = true directly without ever calling this, so a chatstart
     * queued just before it (API not ready yet) was queued and then silently dropped forever.
     */
    _processQueuedChatStart() {
        if (this._queuedChatStart) {
            console.log('[AgentforceChat] Processing queued chat start');
            const event = this._queuedChatStart;
            this._queuedChatStart = null;
            this._handleChatStart(event);
        } else if (this._messageToRetryAfterReinit) {
            // A prior attempt (search-triggered or manual) timed out waiting for
            // the agent's greeting and _attemptReInit() brought us back here with
            // a fresh session - resume that exact message once now, instead of
            // leaving the user back at an empty welcome screen (see
            // _handleAgentGreetingTimeout).
            const retryMessage = this._messageToRetryAfterReinit;
            this._messageToRetryAfterReinit = null;
            console.log('[AgentforceChat] Resuming message after re-init:', retryMessage);
            this._handleChatStart({
                detail: { message: retryMessage, isSearchQuery: true, searchStartsNewChat: true }
            });
        } else {
            // Auto-detect search query and start conversation (core component handles
            // this because inline container may re-render and lose its timeout)
            this._checkAndAutoStartFromSearch();
        }
    }

    /**
     * Check if on a search page and auto-start conversation with search query
     * This is handled in the core component because inline container may re-render
     * and lose its timeout before it fires
     */
    _checkAndAutoStartFromSearch() {
        // When an inline container is present, IT owns search auto-detection - it
        // dispatches its own `chatstart` event (see agentforceChatInlineContainer's
        // _detectSearchQuery/_autoSendSearchQuery). Running this fallback here too
        // would fire _handleChatStart() twice for the same query (once from here,
        // once from the container's dispatched event), sending the message twice.
        // This fallback only applies in pure FAB mode, when there's no container.
        const inlineContainer = window.__agentforceChatInlineContainer;
        if (inlineContainer) {
            console.log('[AgentforceChat] Inline container present - it owns search auto-detect, skipping core fallback');
            return;
        }

        const tokens = window.__agentforceChatDesignTokens || {};

        const autoDetectSearch = tokens.autoDetectSearchQuery === true;
        const searchPagePath = tokens.searchPagePath || '/global-search';
        const searchQueryParam = tokens.searchQueryParam || 'term';

        console.log('[AgentforceChat] Search config:', { autoDetectSearch, searchPagePath, searchQueryParam });

        if (!autoDetectSearch) {
            console.log('[AgentforceChat] Search auto-detect not enabled');
            return;
        }

        const currentPath = window.location.pathname;
        const isSearchPage = currentPath.includes(searchPagePath);

        console.log('[AgentforceChat] Checking for search query:', {
            autoDetectSearch,
            searchPagePath,
            currentPath,
            isSearchPage
        });

        if (!isSearchPage) {
            return;
        }

        // Extract search query from URL
        let searchQuery = null;

        // Try URL parameter first (e.g., ?term=query)
        const urlParams = new URLSearchParams(window.location.search);
        searchQuery = urlParams.get(searchQueryParam);

        // Try path-based search (e.g., /global-search/my%20query)
        if (!searchQuery && currentPath.includes(searchPagePath + '/')) {
            const pathParts = currentPath.split(searchPagePath + '/');
            if (pathParts.length > 1) {
                searchQuery = decodeURIComponent(pathParts[1].split('/')[0]);
            }
        }

        if (!searchQuery) {
            console.log('[AgentforceChat] No search query found in URL');
            return;
        }

        console.log('[AgentforceChat] Found search query:', searchQuery);

        // Check if there's already an active/maximized conversation
        const hasActiveChat = this._isConversationMaximized();

        if (hasActiveChat) {
            console.log('[AgentforceChat] Already have active conversation, not auto-starting');
            return;
        }

        // Small delay to let the page settle, then start conversation
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => {
            console.log('[AgentforceChat] Auto-starting conversation from search query:', searchQuery);

            // Hide inline container welcome screen if present
            if (inlineContainer?.hideWelcome) {
                inlineContainer.hideWelcome();
            }

            // Create synthetic chatstart event
            const syntheticEvent = {
                detail: {
                    message: searchQuery,
                    isSearchQuery: true,
                    searchStartsNewChat: true
                }
            };

            this._handleChatStart(syntheticEvent);
        }, 500);
    }

    /**
     * Check if there's an existing active conversation and project it
     * Called when component is created and API is ready
     * Uses retries because iframe state is restored asynchronously
     */
    _checkAndProjectExistingConversation(attempt = 0) {
        const maxAttempts = 5;
        const embeddedMessaging = document.getElementById('embedded-messaging');

        if (!embeddedMessaging) {
            console.log('[AgentforceChat] No embedded-messaging element for existing conversation check');
            return;
        }

        // Try multiple selectors - iframe name may vary
        let iframe = embeddedMessaging.querySelector('iframe[name="embeddedMessagingFrame"]');
        if (!iframe) {
            iframe = embeddedMessaging.querySelector('iframe');
        }
        const isMaximized = iframe?.classList.contains('isMaximized');

        console.log(`[AgentforceChat] Checking for existing conversation (attempt ${attempt + 1}):`, {
            hasIframe: !!iframe,
            isMaximized
        });

        if (iframe && isMaximized) {
            console.log('[AgentforceChat] Found existing maximized conversation, projecting');

            // Hide the inline container's welcome screen
            const container = window.__agentforceChatInlineContainer;
            if (container?.hideWelcome) {
                container.hideWelcome();
            }

            // Project the chat
            this._projectChatToContainer();
        } else if (attempt < maxAttempts) {
            // Retry - iframe state may be restored asynchronously
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            setTimeout(() => {
                this._checkAndProjectExistingConversation(attempt + 1);
            }, 300);
        }
    }

    /**
     * Set up listener for conversation start to send pending message
     */
    _setupConversationStartListener() {
        if (this._conversationStartHandler) {
            return; // Already set up
        }

        this._conversationStartHandler = () => {
            console.log('[AgentforceChat] Conversation started, watching for agent greeting...');
            // Watch for agent's greeting message to appear before sending user's message
            this._watchForAgentGreeting();
        };

        // Listen for various conversation start events
        window.addEventListener('onEmbeddedMessagingConversationStarted', this._conversationStartHandler);

        // Also try after a delay when chat is launched (fallback)
        console.log('[AgentforceChat] Conversation start listener set up');
    }

    /**
     * Watch for agent's greeting message using Embedded Service events (Bug 1 fix)
     * Uses onEmbeddedMessageSent event instead of unreliable DOM observation
     * On timeout, retries launchChat() while keeping listener active to avoid race conditions
     * Updates loading animation progress as retries happen
     */
    _watchForAgentGreeting(retryCount = 0) {
        const maxRetries = 15;
        const timeoutMs = 4000;
        const totalTimeMs = maxRetries * timeoutMs; // 60 seconds total

        // Prevent duplicate watchers - if one is already active, skip
        if (this._greetingWatcherActive) {
            console.log('[AgentforceChat] Greeting watcher already active, skipping duplicate');
            return;
        }

        this._greetingWatcherActive = true;
        console.log('[AgentforceChat] Setting up agent greeting watcher (will retry up to', maxRetries, 'times)');

        // Track state
        let greetingDetected = false;
        let currentRetry = 0;
        let resendCount = 0;
        const startTime = Date.now();
        // When to resend the first message. Server transcripts (2026-10-15) showed two
        // patterns, and the EndUser echo alone can't tell them apart:
        //  A) first send really lost: agent joins early, nothing follows -> must resend
        //  B) first send delivered but NO echo fired for it: agent joins together with
        //     its reply -> any resend is a visible duplicate
        // So: after the agent joins, wait JOIN_GRACE_MS. A reply (or echo) in that window
        // means it arrived - send nothing. Silence means it was lost - send once.
        // No timed resends before the agent joins (those duplicated while a slow agent
        // was still working on the first copy); only a late safety net if it never joins.
        // 3s (was 12s). A console trace (2026-10-15) showed that when the first
        // message gets through, its EndUser echo arrives in the same millisecond the
        // agent joins - so isConfirmed() is already true and this grace never
        // triggers a resend. It only matters when the first message was lost, and
        // then a shorter wait just makes the question appear sooner (the late copy
        // the SDK releases after the reply happens in that case regardless).
        const JOIN_GRACE_MS = 3000;
        const NO_JOIN_SAFETY_MS = 20000;
        const MAX_RESENDS = 1;
        let agentJoined = false;
        let joinGraceTimer = null;
        const isConfirmed = () => this._pendingMessage
            && this._lastSentMessage === this._pendingMessage
            && this._lastSentAt;

        const participantHandler = () => {
            if (agentJoined || greetingDetected) {
                return;
            }
            agentJoined = true;
            console.log('[AgentforceChat] Agent joined - waiting', JOIN_GRACE_MS / 1000, 's for a reply before deciding whether to resend');
            // Show the chat now: the SDK often fires no echo for the first message, so
            // waiting for that echo meant waiting for the agent's full reply (4-12s).
            // The agent joining (~2-3s in) means the conversation is live on screen.
            revealChat('agent joined the conversation');
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            joinGraceTimer = setTimeout(() => {
                if (greetingDetected || !this._pendingMessage || isConfirmed() || resendCount >= MAX_RESENDS) {
                    return;
                }
                resendCount++;
                console.log('[AgentforceChat] Agent joined but no reply/confirmation after', JOIN_GRACE_MS / 1000, 's - first message was lost, resending once');
                this._messageSent = false;
                this._sendPendingMessage();
            }, JOIN_GRACE_MS);
        };
        window.addEventListener('onEmbeddedMessagingConversationParticipantChanged', participantHandler);
        const stopParticipantHandler = () => {
            window.removeEventListener('onEmbeddedMessagingConversationParticipantChanged', participantHandler);
            if (joinGraceTimer) {
                clearTimeout(joinGraceTimer);
                joinGraceTimer = null;
            }
        };

        // Get container reference for loading updates
        const container = window.__agentforceChatInlineContainer;

        // Start progress animation - update every 500ms for smooth fill
        let progressInterval = null;
        if (container?.updateLoadingProgress) {
            progressInterval = setInterval(() => {
                if (greetingDetected || this._messageSent) {
                    clearInterval(progressInterval);
                    return;
                }
                const elapsed = Date.now() - startTime;
                const progress = Math.min(95, (elapsed / totalTimeMs) * 100); // Cap at 95% until complete
                container.updateLoadingProgress(progress);
            }, 500);
        }

        // Show the chat as soon as the user's own question appears in the conversation,
        // instead of only after the agent's first reply. Measured 2026-10-15: SDK ready
        // in ~2s, but "ready -> chat visible" was ~20s, almost all of it the agent
        // thinking while the visitor stared at an empty box. Revealing on the echo shows
        // their question + the agent's typing state instead. The watcher keeps running
        // after this (it still needs the reply to stop its retry/resend loop).
        let chatRevealed = false;
        const revealChat = (reason) => {
            if (chatRevealed) {
                return;
            }
            chatRevealed = true;
            console.log('[AgentforceChat] Revealing chat -', reason);
            console.timeEnd('[AgentforceChat Timing] ready -> chat visible (greeting)');
            if (container?.completeLoading) {
                container.completeLoading(() => {
                    this._projectChatToContainer();
                });
            } else {
                this._projectChatToContainer();
            }
        };

        // Handler for incoming messages - wait for agent response to reveal chat
        const messageHandler = (event) => {
            if (greetingDetected) {
                return;
            }

            // Sender lives at detail.conversationEntry.sender.role ('Chatbot' | 'EndUser' | 'Agent').
            // Fall back to top-level detail.sender for older payload shapes.
            const detail = event?.detail || {};
            const role = detail?.conversationEntry?.sender?.role
                || detail?.sender?.role
                || detail?.sender
                || 'unknown';

            console.log('[AgentforceChat] Message event received, role:', role);

            // Our own message coming back with a server transcript timestamp = it
            // really reached the conversation. From here retries only wait for the
            // reply, never resend. (The sendTextMessage() Promise is NOT proof - it
            // also resolves when the SDK silently drops a message, which is why an
            // earlier fix based on it stopped messages from arriving at all.)
            if (role === 'EndUser') {
                const entry = detail?.conversationEntry || {};
                const serverConfirmed = !!(entry.transcriptedTimestamp || entry.serverReceivedTimestamp);
                // Must be THIS message - a restored conversation can replay older
                // EndUser entries, which must not count as delivering the new one.
                // If the text can't be read, don't confirm (falls back to one resend).
                let echoedText = null;
                try {
                    echoedText = JSON.parse(entry.entryPayload || '{}')?.abstractMessage?.staticContent?.text ?? null;
                } catch (e) {
                    echoedText = null;
                }
                // Transcripts store some characters HTML-encoded (e.g. "I&#39;d")
                const normalize = (s) => String(s)
                    .replace(/&#39;|&apos;/g, "'")
                    .replace(/&quot;/g, '"')
                    .replace(/&lt;/g, '<')
                    .replace(/&gt;/g, '>')
                    .replace(/&amp;/g, '&')
                    .replace(/\s+/g, ' ')
                    .trim();
                const isThisMessage = echoedText !== null && this._pendingMessage
                    && normalize(echoedText) === normalize(this._pendingMessage);
                if (serverConfirmed && isThisMessage) {
                    this._lastSentMessage = this._pendingMessage;
                    this._lastSentAt = Date.now();
                    console.log('[AgentforceChat] User message confirmed by server - will not resend');
                } else {
                    console.log('[AgentforceChat] User message echo not treated as confirmation - serverConfirmed:', serverConfirmed, 'isThisMessage:', isThisMessage);
                }
                // The conversation is live and showing the question - no need to keep
                // it hidden while the agent thinks
                revealChat('user message is in the conversation');
                return;
            }

            // Reveal chat on first non-user message (Chatbot/Agent/System greeting or reply)
            if (role !== 'EndUser') {
                console.log('[AgentforceChat] Agent response detected - stopping greeting watcher');
                greetingDetected = true;

                // The agent only replies to a question it received, so nothing is
                // pending anymore. Clearing it stops EVERY retry path in
                // _sendPendingMessage. Server transcripts (2026-10-15) showed the
                // question duplicated 0.3-0.5s after the agent's first reply:
                // sendTextMessage can report an error while the conversation is still
                // starting even though the first copy gets through, and its catch()
                // retries every 1s - the first retry after the reply delivered a copy.
                if (this._pendingMessage) {
                    console.log('[AgentforceChat] Agent replied - clearing pending message so no retry can resend it');
                }
                this._pendingMessage = null;
                this._messageSent = true;
                this._greetingWatcherActive = false;
                this._reinitRetryCount = 0;

                if (progressInterval) {
                    clearInterval(progressInterval);
                }

                window.removeEventListener('onEmbeddedMessageSent', messageHandler);
                stopParticipantHandler();

                // Usually already revealed on the user's echo; this covers the case
                // where that echo never arrived
                revealChat('agent replied');
            }
        };

        // Register the handler ONCE - it stays active through all retries
        window.addEventListener('onEmbeddedMessageSent', messageHandler);

        // Retry function that keeps the same listener active
        const scheduleRetry = () => {
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            setTimeout(() => {
                // Check if greeting was detected while we were waiting
                if (greetingDetected) {
                    return; // Success! Handler already cleaned up
                }

                if (currentRetry < maxRetries) {
                    currentRetry++;
                    console.log('[AgentforceChat] No agent message after', timeoutMs / 1000, 's, retrying launchChat() (retry', currentRetry, 'of', maxRetries, ')');

                    // Retry launchChat - listener stays active
                    const utilAPI = window.embeddedservice_bootstrap?.utilAPI;
                    if (utilAPI?.launchChat) {
                        utilAPI.launchChat()
                            .then(() => console.log('[AgentforceChat] Retry launchChat() succeeded'))
                            .catch((error) => console.warn('[AgentforceChat] Retry launchChat() failed:', error));
                    }

                    // Resending is normally decided by participantHandler (agent joined
                    // + silence). This is only the safety net for when the agent never
                    // joins at all within NO_JOIN_SAFETY_MS.
                    const elapsedMs = Date.now() - startTime;
                    if (isConfirmed()) {
                        console.log('[AgentforceChat] Pending message already confirmed sent - not resending, still waiting for agent reply');
                    } else if (this._pendingMessage && !agentJoined && resendCount < MAX_RESENDS && elapsedMs >= NO_JOIN_SAFETY_MS) {
                        resendCount++;
                        console.log('[AgentforceChat] Agent never joined after', Math.round(elapsedMs / 1000), 's - resending once as a safety net');
                        this._messageSent = false;
                        this._sendPendingMessage();
                    }

                    // Schedule next check
                    scheduleRetry();
                } else {
                    // Max retries reached - clean up
                    window.removeEventListener('onEmbeddedMessageSent', messageHandler);
                    stopParticipantHandler();
                    if (progressInterval) {
                        clearInterval(progressInterval);
                    }
                    this._greetingWatcherActive = false;
                    console.error('[AgentforceChat] Max retries reached (', maxRetries, '). Agent greeting not detected.');

                    // Handle timeout - show toast and attempt re-init
                    this._handleAgentGreetingTimeout();
                }
            }, timeoutMs);
        };

        // Start the retry loop
        scheduleRetry();

        console.log('[AgentforceChat] Started watching for agent greeting via events');
    }

    /**
     * Handle timeout when agent greeting is not received after max retries
     * Shows a warning toast and attempts to re-initialize the chat
     */
    _handleAgentGreetingTimeout() {
        console.log('[AgentforceChat] Handling agent greeting timeout');

        const container = window.__agentforceChatInlineContainer;
        const messageToRetry = this._pendingMessage;

        // Show warning toast using platform events or custom event
        this._showWarningToast('Connection timeout', 'Unable to connect to the AI agent. Please try again.');

        // Reset state for retry
        this._pendingMessage = null;
        this._messageSent = false;
        this._greetingWatcherActive = false;

        // Reset projection state
        this._projectionComplete = false;
        this._projectionAttempts = 0;
        this._containerElement = null;

        // Cap how many times we'll re-init-and-retry the same message so a
        // persistently broken session shows the welcome screen again instead of
        // looping forever between timeout and re-init.
        const canRetry = messageToRetry && this._reinitRetryCount < 1;

        if (canRetry) {
            this._reinitRetryCount++;
            // Keep the loading screen up through the re-init below instead of
            // dropping back to welcome - the fresh onEmbeddedMessagingReady
            // handler resumes this exact message once (see
            // _setupMessagingReadyListener), so the user's original
            // question/search still gets answered instead of silently vanishing.
            console.log('[AgentforceChat] Will retry pending message once after re-init:', messageToRetry);
            this._messageToRetryAfterReinit = messageToRetry;
        } else {
            this._reinitRetryCount = 0;
            if (container?.hideLoading) {
                container.hideLoading();
            }
            if (container?.reset) {
                container.reset();
            }
        }

        // Attempt to re-initialize the embedded service
        this._attemptReInit();
    }

    /**
     * Show a warning toast notification
     */
    _showWarningToast(title, message) {
        // Dispatch a custom event that can be caught by a toast handler
        // In Experience Cloud, we use a custom event since ShowToastEvent isn't available
        const toastEvent = new CustomEvent('agentforcetoast', {
            detail: {
                title: title,
                message: message,
                variant: 'warning'
            },
            bubbles: true,
            composed: true
        });
        document.dispatchEvent(toastEvent);

        // Also log to console
        console.warn(`[AgentforceChat] Toast: ${title} - ${message}`);

        // Create a simple DOM-based toast as fallback
        this._createFallbackToast(title, message);
    }

    /**
     * Create a simple DOM-based toast notification as fallback
     * Uses safe DOM methods instead of innerHTML to prevent XSS
     */
    _createFallbackToast(title, message) {
        const toast = document.createElement('div');
        toast.className = 'agentforce-toast agentforce-toast-warning';

        const content = document.createElement('div');
        content.className = 'agentforce-toast-content';

        const titleEl = document.createElement('strong');
        titleEl.textContent = title;

        const messageEl = document.createElement('p');
        messageEl.textContent = message;

        content.appendChild(titleEl);
        content.appendChild(messageEl);
        toast.appendChild(content);

        // Inject toast styles if not already present
        if (!document.getElementById('agentforce-toast-styles')) {
            const styles = document.createElement('style');
            styles.id = 'agentforce-toast-styles';
            styles.textContent = `
                .agentforce-toast {
                    position: fixed;
                    top: 20px;
                    left: 50%;
                    transform: translateX(-50%);
                    z-index: 10000;
                    padding: 16px 24px;
                    border-radius: 8px;
                    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
                    animation: agentforce-toast-in 0.3s ease-out;
                    font-family: 'Salesforce Sans', Arial, sans-serif;
                }
                .agentforce-toast-warning {
                    background: #fef3cd;
                    border: 1px solid #ffc107;
                    color: #856404;
                }
                .agentforce-toast-content strong {
                    display: block;
                    margin-bottom: 4px;
                }
                .agentforce-toast-content p {
                    margin: 0;
                    font-size: 14px;
                }
                @keyframes agentforce-toast-in {
                    from { opacity: 0; transform: translateX(-50%) translateY(-20px); }
                    to { opacity: 1; transform: translateX(-50%) translateY(0); }
                }
                @keyframes agentforce-toast-out {
                    from { opacity: 1; transform: translateX(-50%) translateY(0); }
                    to { opacity: 0; transform: translateX(-50%) translateY(-20px); }
                }
            `;
            document.head.appendChild(styles);
        }

        document.body.appendChild(toast);

        // Auto-remove after 5 seconds
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => {
            toast.style.animation = 'agentforce-toast-out 0.3s ease-out forwards';
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            setTimeout(() => toast.remove(), 300);
        }, 5000);
    }

    /**
     * Attempt to re-initialize the embedded service after a failure
     */
    _attemptReInit() {
        console.log('[AgentforceChat] Attempting to re-initialize chat');

        // Clear any existing conversation state
        this._conversationEnded = true;

        // Reset bootstrap state
        this._bootstrapInitialized = false;
        this._apiReady = false;
        this._sendInProgress = false;

        // Remove existing iframe if present
        const embeddedMessaging = document.getElementById('embedded-messaging');
        if (embeddedMessaging) {
            const iframe = embeddedMessaging.querySelector('iframe');
            if (iframe) {
                iframe.remove();
            }
        }

        // Clear embedded service storage
        this._clearEmbeddedServiceStoragePreInit();

        // Re-initialize after a brief delay
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => {
            this._conversationEnded = false;
            this._initializeChat();
        }, 500);
    }

    /**
     * Send the pending message to the agent
     */
    _sendPendingMessage() {
        if (!this._pendingMessage || this._messageSent) {
            console.log('[AgentforceChat] No pending message or already sent');
            return;
        }

        // sendTextMessage's Promise can take longer to settle than the 4s gap
        // between greeting-watcher retries. Without this guard, a retry firing
        // before the previous call resolves starts a second concurrent send -
        // and if both eventually succeed, the agent gets the message twice.
        if (this._sendInProgress) {
            console.log('[AgentforceChat] A send is already in progress, skipping duplicate attempt');
            return;
        }

        const utilAPI = window.embeddedservice_bootstrap?.utilAPI;
        if (utilAPI?.sendTextMessage) {
            // Never resend a question the server already confirmed (its EndUser echo
            // came back - see _watchForAgentGreeting), and cap it at 2 attempts. The
            // earlier "exactly once" lock left the chat empty when the first attempt
            // was silently dropped: the chat iframe's execute() ignores a message that
            // arrives before it has its own sessionId, yet still reports success. The
            // Head Markup dedupe blocks bursts and anything already delivered.
            const alreadyConfirmed = this._lastSentMessage === this._pendingMessage && this._lastSentAt;
            if (alreadyConfirmed) {
                console.log('[AgentforceChat] Question already confirmed by the server - not sending again');
                return;
            }
            if (this._sendCallsForCurrentQuestion >= 2) {
                console.log('[AgentforceChat] Question already sent twice - blocking any further send');
                return;
            }
            this._sendCallsForCurrentQuestion++;
            console.log('[AgentforceChat] Sending pending message:', this._pendingMessage);
            this._sendInProgress = true;
            this._lastSendAttemptAt = Date.now();
            try {
                // sendTextMessage returns a Promise that rejects if called before
                // the SDK's own internal readiness (separate from onEmbeddedMessagingReady)
                // - wrap in Promise.resolve() so a rejection is caught here instead of
                // becoming an uncaught promise error, and only mark as sent on success.
                Promise.resolve(utilAPI.sendTextMessage(this._pendingMessage))
                    .then(() => {
                        this._sendInProgress = false;
                        this._messageSent = true;
                        console.log('[AgentforceChat] Pending message sent successfully');
                    })
                    .catch((error) => {
                        this._sendInProgress = false;
                        // NOTE: a rejection here does NOT mean the message was lost - the
                        // first copy often reaches the conversation anyway. The retry stops
                        // as soon as the agent replies (see _watchForAgentGreeting).
                        console.warn('[AgentforceChat] sendTextMessage rejected, retrying in 1s:', error);
                        // eslint-disable-next-line @lwc/lwc/no-async-operation
                        setTimeout(() => this._sendPendingMessage(), 1000);
                    });
            } catch (error) {
                this._sendInProgress = false;
                console.error('[AgentforceChat] Error sending pending message:', error);
                // Retry after a delay
                // eslint-disable-next-line @lwc/lwc/no-async-operation
                setTimeout(() => this._sendPendingMessage(), 1000);
            }
        } else {
            console.log('[AgentforceChat] sendTextMessage API not available, retrying...');
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            setTimeout(() => this._sendPendingMessage(), 500);
        }
    }

    // ==================== CHAT PROJECTION ====================

    /**
     * Position the floating chat UI over the inline container using CSS
     * Instead of moving DOM elements (which causes fighting), we use CSS positioning
     */
    _projectChatToContainer() {
        // Guard against multiple projections - but only if the projection is actually
        // still in effect. hasInlineContainer is briefly false while the SPA swaps pages
        // (container not yet laid out), and a navigation check / ready handler hitting
        // that window hides the chat and strips the projection without clearing this
        // flag. Skipping here would then leave a live conversation invisible for good.
        if (this._projectionComplete) {
            const embeddedMessaging = document.getElementById('embedded-messaging');
            const stillProjected = embeddedMessaging?.classList.contains('projected-inline')
                && !document.getElementById('agentforce-hide-chat-page-styles');
            if (stillProjected) {
                console.log('[AgentforceChat] Projection already complete, skipping');
                return;
            }
            console.log('[AgentforceChat] Projection was undone since it completed (chat hidden/unprojected) - re-projecting');
            this._projectionComplete = false;
        }

        // Don't project if user has switched to FAB mode via minimize
        if (this._inFabModeOverride) {
            console.log('[AgentforceChat] In FAB mode override, skipping projection');
            return;
        }

        console.log('[AgentforceChat] _projectChatToContainer called, attempt:', this._projectionAttempts);

        const container = window.__agentforceChatInlineContainer;
        if (!container || !container.element) {
            console.log('[AgentforceChat] Inline container not ready, retrying...');
            this._projectionAttempts++;
            if (this._projectionAttempts < 10) {
                // eslint-disable-next-line @lwc/lwc/no-async-operation
                setTimeout(() => this._projectChatToContainer(), 200);
            }
            return;
        }

        const embeddedMessaging = document.getElementById('embedded-messaging');
        if (!embeddedMessaging) {
            console.log('[AgentforceChat] embedded-messaging not found, retrying...');
            this._projectionAttempts++;
            if (this._projectionAttempts < 10) {
                // eslint-disable-next-line @lwc/lwc/no-async-operation
                setTimeout(() => this._projectChatToContainer(), 200);
            }
            return;
        }

        console.log('[AgentforceChat] Positioning chat over container:', container.id);

        // The container may have registered after we'd already hidden the chat for
        // a container-less page
        this._showChatOnThisPage();

        // DON'T move the DOM - just add classes and inject positioning styles
        embeddedMessaging.classList.add('projected-inline');
        embeddedMessaging.classList.add('show-chat');

        // Store container reference for position updates
        this._containerElement = container.element;

        // Inject CSS that positions the chat over the container
        this._injectProjectionStyles();

        // Watch for minimize action to end chat and reset to welcome screen
        this._watchForMinimize(embeddedMessaging);

        // Update position now and whenever the layout can change. Page scrolling no
        // longer needs it (absolute positioning scrolls with the page); the scroll
        // listener is kept only as a harmless safety net (page coordinates don't
        // change on scroll, so it never moves the chat).
        this._updateChatPosition();
        if (!this._positionListenersAdded) {
            this._positionListenersAdded = true;
            window.addEventListener('scroll', () => this._updateChatPosition(), true);
            window.addEventListener('resize', () => this._updateChatPosition());
        }
        // Content above the container changing size (banners, tabs, images loading)
        // moves it without any scroll/resize event - follow that too.
        if (typeof ResizeObserver === 'function') {
            if (this._layoutObserver) {
                this._layoutObserver.disconnect();
            }
            this._layoutObserver = new ResizeObserver(() => this._updateChatPosition());
            this._layoutObserver.observe(this._containerElement);
        }

        // Hide the FAB button directly
        this._hideFabButton();

        this._projectionComplete = true;
        console.log('[AgentforceChat] Chat positioned successfully');
    }

    /**
     * Hide the FAB button using CSS (works even if FAB is in shadow DOM or created later)
     */
    _hideFabButton() {
        const styleId = 'agentforce-hide-fab-styles';
        if (document.getElementById(styleId)) {
            console.log('[AgentforceChat] FAB hiding styles already injected');
            return;
        }

        const styles = document.createElement('style');
        styles.id = styleId;
        styles.textContent = `
            /* Hide only the FAB button element itself, not the #embedded-messaging
               container. Hiding the container (visibility:hidden / display:none)
               causes browsers to throttle or pause the inner iframe's document,
               which breaks the Embedded Service SSE session. */
            #embedded-messaging > button,
            #embedded-messaging button[class*="embeddedMessaging"],
            #embedded-messaging [class*="embeddedMessagingFabButton"],
            #embedded-messaging [class*="minimized"]:not(iframe),
            #embedded-messaging [class*="Minimized"]:not(iframe) {
                display: none !important;
            }

            /* Keep the non-iframe chrome invisible until projected, but the iframe
               itself stays rendered so its internal document keeps running.
               0.01 (not 0) so Chrome's compositor still treats the iframe as
               visible and doesn't throttle its timers - see note in
               _injectInitialHidingStyles. */
            #embedded-messaging:not(.projected-inline):not(.show-chat) iframe:not(.isMaximized) {
                opacity: 0.01 !important;
                pointer-events: none !important;
            }
        `;
        document.head.appendChild(styles);
        console.log('[AgentforceChat] Injected FAB hiding styles');
    }

    /**
     * Update the chat position to overlay the container
     */
    _updateChatPosition() {
        if (!this._containerElement) return;

        const rect = this._containerElement.getBoundingClientRect();
        const embeddedMessaging = document.getElementById('embedded-messaging');
        if (!embeddedMessaging) return;

        // The chat is a fixed overlay outside the container, so it would cover the
        // container's "Powered by" footer. Stop it short of the footer strip instead.
        const hasFooter = window.__agentforceChatInlineContainer?.hasPoweredByFooter?.() === true;
        const footerHeight = hasFooter ? POWERED_BY_FOOTER_HEIGHT : 0;

        // Page coordinates for the position:absolute chat (html/body are static on
        // this site, so the document is the containing block). Stable while the
        // page scrolls - only layout changes move it.
        embeddedMessaging.style.setProperty('--container-top', `${rect.top + window.scrollY}px`);
        embeddedMessaging.style.setProperty('--container-left', `${rect.left + window.scrollX}px`);
        embeddedMessaging.style.setProperty('--container-width', `${rect.width}px`);
        embeddedMessaging.style.setProperty('--container-height', `${Math.max(rect.height - footerHeight, 0)}px`);
        embeddedMessaging.style.setProperty('--container-radius', hasFooter ? '12px 12px 0 0' : '12px');
    }

    /**
     * Watch for minimize action in inline mode to end chat and reset to welcome screen
     * Only triggers on actual minimize button click, not on other DOM changes
     * Only applies when in inline mode - FAB mode uses default minimize behavior
     */
    _watchForMinimize(embeddedMessaging) {
        // Clean up existing observer
        if (this._minimizeObserver) {
            this._minimizeObserver.disconnect();
        }

        // Track the last known state of the iframe
        let wasMaximized = true;

        this._minimizeObserver = new MutationObserver((mutations) => {
            // Only handle minimize in inline mode
            if (!this.hasInlineContainer || this._inFabModeOverride) {
                return;
            }

            for (const mutation of mutations) {
                // Only watch for class changes on the iframe
                if (mutation.type === 'attributes' && mutation.attributeName === 'class') {
                    const target = mutation.target;
                    // Check if this is the chat iframe
                    if (target.tagName === 'IFRAME' && target.name === 'embeddedMessagingFrame') {
                        const isMaximized = target.classList.contains('isMaximized');

                        // Only trigger if transitioning FROM maximized TO not maximized
                        if (wasMaximized && !isMaximized) {
                            console.log('[AgentforceChat] Chat minimize detected in inline mode');

                            // Double-check with a short delay to avoid false positives
                            // eslint-disable-next-line @lwc/lwc/no-async-operation
                            setTimeout(() => {
                                // Re-check - if still not maximized, it's a real minimize
                                if (!target.classList.contains('isMaximized')) {
                                    console.log('[AgentforceChat] Confirmed minimize - ending chat and resetting');
                                    this._endChatAndReset();
                                } else {
                                    console.log('[AgentforceChat] False minimize detection, ignoring');
                                }
                            }, 100);
                        }

                        wasMaximized = isMaximized;
                    }
                }
            }
        });

        this._minimizeObserver.observe(embeddedMessaging, {
            attributes: true,
            attributeFilter: ['class'],
            subtree: true
        });

        console.log('[AgentforceChat] Started watching for minimize action (inline mode only)');
    }

    /**
     * End the current chat and reset to welcome screen (inline mode only)
     */
    _endChatAndReset() {
        console.log('[AgentforceChat] Ending chat and resetting to welcome screen');

        // Stop watching for minimize
        if (this._minimizeObserver) {
            this._minimizeObserver.disconnect();
            this._minimizeObserver = null;
        }

        // Clean up projection styles (hides the chat UI)
        this._cleanupInlineStyles();

        // Reset the inline container to show welcome screen
        const container = window.__agentforceChatInlineContainer;
        if (container?.reset) {
            container.reset();
        }

        // Reset projection state
        this._projectionComplete = false;
        this._pendingMessage = null;
        this._messageSent = false;

        // Publish session ended event
        this._publishActivityEvent('SESSION_ENDED', {
            source: 'user_minimize',
            reason: 'inline_minimize'
        });

        // Reset session for next chat
        this._sessionId = null;
        this._messageCount = 0;

        console.log('[AgentforceChat] Chat ended and reset complete');
    }

    /**
     * Switch from inline mode to FAB mode
     */
    _switchToFabMode() {
        console.log('[AgentforceChat] Switching to FAB mode');

        // Stop watching for minimize
        if (this._minimizeObserver) {
            this._minimizeObserver.disconnect();
            this._minimizeObserver = null;
        }

        // Hide the inline container
        const container = window.__agentforceChatInlineContainer;
        if (container?.element) {
            container.element.style.display = 'none';
            console.log('[AgentforceChat] Hid inline container');
        }

        // Clean up inline styles and show FAB
        this._cleanupInlineStyles();

        // Clear the inline container reference so hasInlineContainer returns false
        // This prevents re-projection until user navigates back
        this._projectionComplete = false;
        this._inFabModeOverride = true;

        console.log('[AgentforceChat] Now in FAB mode');
    }

    /**
     * Inject CSS to style the projected chat
     */
    _injectProjectionStyles() {
        const styleId = 'agentforce-projection-styles';
        if (document.getElementById(styleId)) {
            return;
        }

        const styles = document.createElement('style');
        styles.id = styleId;
        styles.textContent = `
            /* Position chat over the container using CSS custom properties.
               absolute in PAGE coordinates (not fixed in viewport coordinates): the
               browser scrolls it together with the page natively. fixed + a scroll
               listener always lagged one frame behind the compositor's scroll and
               visibly jittered. Verified live in the console 2026-10-16.
               z-index must stay between the site's div.curtain-blur overlay (100)
               and its fixed header (7000) - z-index 2 put it behind the blur. */
            #embedded-messaging.projected-inline {
                opacity: 1 !important;
                pointer-events: auto !important;
                position: absolute !important;
                top: var(--container-top, 0) !important;
                left: var(--container-left, 0) !important;
                width: var(--container-width, 400px) !important;
                height: var(--container-height, 600px) !important;
                right: auto !important;
                bottom: auto !important;
                z-index: 1000 !important;
            }

            /* Style the iframe to fill the positioned container */
            #embedded-messaging.projected-inline iframe {
                position: absolute !important;
                top: 0 !important;
                left: 0 !important;
                width: 100% !important;
                height: 100% !important;
                max-width: none !important;
                max-height: none !important;
                border-radius: var(--container-radius, 12px) !important;
                border: none !important;
            }

            /* Hide FAB button in inline mode */
            #embedded-messaging.projected-inline > button {
                display: none !important;
            }

            /* Make inner container fill the space */
            #embedded-messaging.projected-inline > div {
                position: absolute !important;
                top: 0 !important;
                left: 0 !important;
                width: 100% !important;
                height: 100% !important;
            }
        `;
        document.head.appendChild(styles);
    }

    // ==================== EVENT HANDLERS ====================

    /**
     * Handle chatstart event from inline container
     */
    _handleChatStart(event) {
        const { message, isSearchQuery, searchStartsNewChat: eventSearchStartsNewChat } = event.detail || {};
        console.log('[AgentforceChat] Chat start requested:', message, 'isSearchQuery:', isSearchQuery);
        console.log('[AgentforceChat] Current state - conversationEnded:', this._conversationEnded, 'apiReady:', this._apiReady);

        // If API not ready yet, queue this request
        if (!this._apiReady) {
            console.log('[AgentforceChat] API not ready, queuing chat start');
            this._queuedChatStart = event;
            return;
        }

        // Use event detail as source of truth for searchStartsNewChat, fallback to design tokens
        const searchStartsNewChat = eventSearchStartsNewChat !== undefined
            ? eventSearchStartsNewChat
            : (window.__agentforceChatDesignTokens?.searchStartsNewChat !== false);

        // Check if there's an active maximized conversation (reliable indicator vs _sessionId)
        const hasMaximizedChat = this._isConversationMaximized();
        console.log('[AgentforceChat] hasMaximizedChat:', hasMaximizedChat, 'searchStartsNewChat:', searchStartsNewChat);

        // Bug 2 fix: If previous conversation ended, reset state before starting new chat
        // IMPORTANT: Queue this chat start and return - the reset will trigger re-init
        // which will process the queued chat start when API is ready again
        if (this._conversationEnded) {
            console.log('[AgentforceChat] Previous conversation ended, resetting for fresh start');

            // Show loading screen while we reset (user already dismissed welcome screen)
            const container = window.__agentforceChatInlineContainer;
            if (container?.showLoading) {
                container.showLoading();
            }

            this._queuedChatStart = event;
            this._resetForNewConversation();
            return; // Don't continue - wait for re-init to process queued chat
        }

        // If this is a search query and searchStartsNewChat is false, AND there's an active chat,
        // just send the message to existing conversation
        if (isSearchQuery && !searchStartsNewChat && hasMaximizedChat) {
            console.log('[AgentforceChat] Resuming existing chat with search query');

            // Hide the welcome screen
            const container = window.__agentforceChatInlineContainer;
            if (container?.hideWelcome) {
                container.hideWelcome();
            }

            // Project if not already done
            this._projectChatToContainer();

            // Send the message to existing conversation
            const utilAPI = window.embeddedservice_bootstrap?.utilAPI;
            if (utilAPI?.sendTextMessage && message) {
                console.log('[AgentforceChat] Sending search query to existing chat:', message);
                try {
                    Promise.resolve(utilAPI.sendTextMessage(message)).catch((error) => {
                        console.warn('[AgentforceChat] sendTextMessage to existing chat rejected:', error);
                    });
                } catch (error) {
                    console.error('[AgentforceChat] Error sending search query:', error);
                }
            }
            return;
        }

        // New search while a conversation already exists -> end that conversation and
        // start a fresh one. Uses the SDK's own userVerificationAPI.clearSession(true),
        // which ends the session WITHOUT tearing down/re-initializing the SDK - every
        // earlier attempt that went through iframe removal + bootstrap.init() (the
        // _resetForNewConversation path) caused duplicates, slow opens or a blank chat.
        // Confirmed manually in the console on 2026-10-15 to give a clean conversation.
        const userVerificationAPI = window.embeddedservice_bootstrap?.userVerificationAPI;
        if (isSearchQuery && searchStartsNewChat && !event?.detail?.afterClearSession
            && this._hasExistingConversation() && typeof userVerificationAPI?.clearSession === 'function') {
            console.log('[AgentforceChat] New search with an existing conversation - ending it via clearSession(true) before starting a new one');
            // The SDK fires onEmbeddedMessagingConversationClosed for this; don't let
            // that handler flag the conversation as "ended", or this very chat start
            // would be routed into the reset + re-init path we're avoiding.
            this._clearingForNewSearchUntil = Date.now() + 15000;
            Promise.resolve()
                .then(() => userVerificationAPI.clearSession(true))
                .catch((error) => console.warn('[AgentforceChat] clearSession(true) failed, continuing in the current conversation:', error))
                .finally(() => {
                    this._conversationId = null;
                    sessionStorage.removeItem('agentforce_conversation_id');
                    // eslint-disable-next-line @lwc/lwc/no-async-operation
                    setTimeout(() => {
                        this._handleChatStart({ detail: { ...event.detail, afterClearSession: true } });
                    }, 500);
                });
            return;
        }

        // Store the pending message
        if (message) {
            this._pendingMessage = message;
            this._messageSent = false; // Reset flag for new message
            this._sendCallsForCurrentQuestion = 0; // new question - its one send is available
            // New chat start - a previous chat's identical message mustn't count
            // as already delivered for this one
            this._lastSentMessage = null;
            this._lastSentAt = null;
        }

        // Show the loading screen in the container (replaces welcome screen)
        const container = window.__agentforceChatInlineContainer;
        if (container?.showLoading) {
            container.showLoading();
        } else if (container?.hideWelcome) {
            // Fallback if showLoading not available
            container.hideWelcome();
        }

        // DON'T position chat yet - wait until loading completes
        // this._projectChatToContainer();

        // Launch the chat - this will start a new conversation if none exists.
        // Gate on prechat prefill so we don't launchChat before setHiddenPrechatFields
        // has populated a required hidden field (would leave the session blocked).
        // _applyPrechatPrefill resolves fast when no prechat is configured or when
        // the user is a guest, so this adds no perceptible delay in those cases.
        const utilAPI = window.embeddedservice_bootstrap?.utilAPI;
        if (utilAPI?.launchChat) {
            // Kick off (or reuse) the prefill promise before we launch.
            const prechatReady = this._applyPrechatPrefill();

            prechatReady.then(() => {
                // Start watching for agent response FIRST so the listener is registered
                // before sendTextMessage fires its own onEmbeddedMessageSent echo.
                // eslint-disable-next-line @lwc/lwc/no-async-operation
                setTimeout(() => {
                    console.log('[AgentforceChat] Starting agent response watcher');
                    this._watchForAgentGreeting();
                }, 300);

                // launchChat() rejects if called before the SDK's own
                // onEmbeddedMessagingButtonCreated readiness, even though
                // onEmbeddedMessagingReady (which gates _apiReady) already fired. A log
                // (2026-10-15) showed exactly that on a first open: the rejected launch
                // was only retried by the greeting watcher 4s later, and meanwhile the
                // question was sent into a chat that wasn't open yet (which the SDK can
                // hold and deliver late - a duplicate). So: retry the launch quickly
                // (on ButtonCreated or every LAUNCH_RETRY_MS), and send the question
                // only once launchChat() has actually succeeded.
                const LAUNCH_RETRY_MS = 500;
                const MAX_LAUNCH_ATTEMPTS = 12;
                let launchAttempts = 0;
                let launchDone = false;
                let launchInFlight = false;
                let launchRetryTimer = null;

                // First message goes out on ConversationStarted only (see finishLaunch)
                const FIRST_SEND_WARN_MS = 10000;
                const FIRST_SEND_DELAY_MS = 300;
                let conversationStarted = false;
                let firstSendDone = false;
                let firstSendFallback = null;
                const sendFirstMessage = (reason) => {
                    if (firstSendDone) {
                        return;
                    }
                    firstSendDone = true;
                    window.removeEventListener('onEmbeddedMessagingConversationStarted', onConversationStarted);
                    if (firstSendFallback) {
                        clearTimeout(firstSendFallback);
                    }
                    console.log('[AgentforceChat] Sending first message in', FIRST_SEND_DELAY_MS, 'ms -', reason);
                    // Small fixed gap after ConversationStarted (the old flow used 600ms
                    // after launch) to give the SDK a moment to finish setting up.
                    // eslint-disable-next-line @lwc/lwc/no-async-operation
                    setTimeout(() => this._sendPendingMessage(), FIRST_SEND_DELAY_MS);
                };
                const onConversationStarted = () => {
                    conversationStarted = true;
                    // Only send once the chat is actually launched; if the launch is
                    // still being retried, finishLaunch() sends right after it succeeds
                    if (launchDone) {
                        sendFirstMessage('conversation started');
                    }
                };

                const finishLaunch = (sendReason) => {
                    launchDone = true;
                    window.removeEventListener('onEmbeddedMessagingButtonCreated', onButtonCreated);
                    if (launchRetryTimer) {
                        clearTimeout(launchRetryTimer);
                    }
                    console.log('[AgentforceChat] Chat launched -', sendReason, '- sending the question once the conversation has started');
                    // Agentforce agents don't emit a greeting until they receive a user
                    // message, so the pending message is what kicks the conversation off.
                    // But it must NOT go out before onEmbeddedMessagingConversationStarted:
                    // logs + transcripts (2026-10-15) showed a message sent earlier is held
                    // by the SDK, never confirmed, and released only after the agent's
                    // reply - so it either stalls the chat or, once our resend gets through,
                    // shows up as a duplicate. Fallback in case the event never comes
                    // (e.g. an existing conversation that was only resumed).
                    if (conversationStarted) {
                        sendFirstMessage('conversation had already started');
                    } else {
                        // Strict: never send before ConversationStarted (client decision,
                        // 2026-10-15). If it never arrives the question is NOT sent - this
                        // timer only logs it so the case is visible when debugging.
                        // eslint-disable-next-line @lwc/lwc/no-async-operation
                        firstSendFallback = setTimeout(() => {
                            if (!firstSendDone) {
                                console.warn('[AgentforceChat] No ConversationStarted', FIRST_SEND_WARN_MS / 1000, 's after launch - question NOT sent (send only after ConversationStarted)');
                            }
                        }, FIRST_SEND_WARN_MS);
                    }
                };

                const tryLaunch = (reason) => {
                    if (launchDone || launchInFlight) {
                        return;
                    }
                    launchInFlight = true;
                    launchAttempts++;
                    if (launchRetryTimer) {
                        clearTimeout(launchRetryTimer);
                        launchRetryTimer = null;
                    }
                    console.log('[AgentforceChat] Launching chat (attempt', launchAttempts, '-', reason + ')');
                    Promise.resolve(utilAPI.launchChat())
                        .then(() => {
                            launchInFlight = false;
                            if (!launchDone) {
                                finishLaunch('launchChat() succeeded');
                            }
                        })
                        .catch((error) => {
                            launchInFlight = false;
                            if (launchDone) {
                                return;
                            }
                            if (launchAttempts >= MAX_LAUNCH_ATTEMPTS) {
                                console.warn('[AgentforceChat] launchChat() still rejecting after', launchAttempts, 'attempts - sending anyway, greeting watcher keeps retrying the launch:', error);
                                finishLaunch('launch attempts exhausted');
                                return;
                            }
                            console.warn('[AgentforceChat] launchChat() rejected, retrying in', LAUNCH_RETRY_MS, 'ms:', error);
                            // eslint-disable-next-line @lwc/lwc/no-async-operation
                            launchRetryTimer = setTimeout(() => tryLaunch('retry'), LAUNCH_RETRY_MS);
                        });
                };

                const onButtonCreated = () => tryLaunch('SDK button created');
                window.addEventListener('onEmbeddedMessagingButtonCreated', onButtonCreated);

                // Registered before the first launch attempt so the event can't be missed
                window.addEventListener('onEmbeddedMessagingConversationStarted', onConversationStarted);

                tryLaunch('initial');
            });
        }
    }

    /**
     * Check if there's a maximized (active) conversation
     * More reliable than _sessionId which is generated on API ready
     */
    /**
     * Whether a conversation already exists that a new search would otherwise be
     * appended to. Prefers the stored conversation id (survives SPA navigation via
     * sessionStorage); the iframe class check covers both the old "isMaximized" and
     * the current "maximized"/"state-maximized" class names.
     */
    _hasExistingConversation() {
        if (this._conversationId || sessionStorage.getItem('agentforce_conversation_id')) {
            return true;
        }
        const iframe = document.querySelector('#embedded-messaging iframe');
        return !!iframe && ['isMaximized', 'maximized', 'state-maximized'].some((c) => iframe.classList.contains(c));
    }

    _isConversationMaximized() {
        const embeddedMessaging = document.getElementById('embedded-messaging');
        if (!embeddedMessaging) {
            return false;
        }

        let iframe = embeddedMessaging.querySelector('iframe[name="embeddedMessagingFrame"]');
        if (!iframe) {
            iframe = embeddedMessaging.querySelector('iframe');
        }

        return iframe?.classList.contains('isMaximized') || false;
    }

    /**
     * Reset component state for a new conversation (Bug 2 fix)
     * Called when starting a chat after previous conversation ended
     * Uses clearSession() to properly reset Embedded Service state so launchChat()
     * starts a fresh conversation instead of showing the ended one.
     */
    _resetForNewConversation() {
        console.log('[AgentforceChat] Resetting state for new conversation');

        // Reset internal state
        this._conversationEnded = false;
        this._pendingMessage = null;
        this._messageSent = false;
        this._sendInProgress = false;
        this._sessionId = null;
        this._messageCount = 0;
        this._greetingWatcherActive = false;

        // Reset projection state to allow fresh projection
        this._projectionComplete = false;
        this._projectionAttempts = 0;
        this._containerElement = null;

        // Remove inline projection styles so chat can be re-projected
        const embeddedMessaging = document.getElementById('embedded-messaging');
        if (embeddedMessaging) {
            embeddedMessaging.classList.remove('projected-inline', 'show-chat');
        }

        // Clear the Embedded Service session/UI to allow fresh start
        // This is necessary because launchChat() alone won't start a new conversation
        // when the previous one has ended - it just shows the ended UI
        this._clearEmbeddedServiceForNewConversation();

        console.log('[AgentforceChat] State reset complete, ready for new conversation');
    }

    /**
     * Clear Embedded Service state to allow a fresh conversation
     * Tries multiple approaches since different API versions have different methods
     */
    _clearEmbeddedServiceForNewConversation() {
        console.log('[AgentforceChat] Attempting to clear Embedded Service for new conversation');

        // NOTE: On Agentforce, utilAPI.clearSession and utilAPI.clearComponent are NOT implemented
        // and even accessing these properties throws an error. We skip directly to manual cleanup.
        // This is different from standard Enhanced Web Chat which has these methods available.

        // Manual cleanup: Remove the iframe to force recreation
        const embeddedMessaging = document.getElementById('embedded-messaging');
        let iframeRemoved = false;
        if (embeddedMessaging) {
            const iframe = embeddedMessaging.querySelector('iframe[name="embeddedMessagingFrame"]') ||
                          embeddedMessaging.querySelector('iframe');
            if (iframe) {
                console.log('[AgentforceChat] Removing iframe to force fresh conversation');
                iframe.remove();
                iframeRemoved = true;
            }
        }

        // Also clear any localStorage/sessionStorage keys that might hold conversation state
        try {
            const keysToRemove = [];
            for (let i = 0; i < sessionStorage.length; i++) {
                const key = sessionStorage.key(i);
                if (key && (key.includes('embedded') || key.includes('messaging') || key.includes('conversation'))) {
                    keysToRemove.push(key);
                }
            }
            keysToRemove.forEach(key => {
                if (!key.includes('agentforce_')) { // Don't remove our own keys
                    console.log('[AgentforceChat] Removing sessionStorage key:', key);
                    sessionStorage.removeItem(key);
                }
            });
        } catch (error) {
            console.warn('[AgentforceChat] Error clearing storage:', error);
        }

        // CRITICAL: If we removed the iframe, we MUST reset _bootstrapInitialized
        // and re-initialize so bootstrap.init() creates a new iframe.
        // This handles SPA navigation where the component stays alive but needs fresh chat.
        if (iframeRemoved) {
            console.log('[AgentforceChat] Iframe removed, resetting bootstrap state for re-init');
            this._bootstrapInitialized = false;
            this._apiReady = false;

            // Re-initialize after a brief delay to let DOM settle
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            setTimeout(() => {
                console.log('[AgentforceChat] Re-initializing chat after iframe removal');
                this._initializeChat();
            }, 100);
        }
    }

    /**
     * Clear Embedded Service storage BEFORE bootstrap.init() runs
     * This is called on page load when we detect a previous conversation ended.
     * Unlike _clearEmbeddedServiceForNewConversation(), this does NOT remove the iframe
     * because the iframe doesn't exist yet (we're clearing BEFORE init creates it).
     *
     * This ensures bootstrap.init() starts with a clean slate and doesn't
     * restore the ended conversation state from cache.
     */
    _clearEmbeddedServiceStoragePreInit() {
        console.log('[AgentforceChat] Clearing Embedded Service storage before init');

        // Clear sessionStorage keys used by Embedded Service
        try {
            const keysToRemove = [];
            for (let i = 0; i < sessionStorage.length; i++) {
                const key = sessionStorage.key(i);
                if (key && (key.includes('embedded') || key.includes('messaging') || key.includes('conversation') || key.includes('MIAW'))) {
                    keysToRemove.push(key);
                }
            }
            keysToRemove.forEach(key => {
                if (!key.includes('agentforce_')) { // Don't remove our own keys
                    console.log('[AgentforceChat] Pre-init: Removing sessionStorage key:', key);
                    sessionStorage.removeItem(key);
                }
            });
        } catch (error) {
            console.warn('[AgentforceChat] Error clearing sessionStorage:', error);
        }

        // Clear localStorage keys used by Embedded Service
        try {
            const keysToRemove = [];
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && (key.includes('embedded') || key.includes('messaging') || key.includes('conversation') || key.includes('MIAW'))) {
                    keysToRemove.push(key);
                }
            }
            keysToRemove.forEach(key => {
                if (!key.includes('agentforce_')) {
                    console.log('[AgentforceChat] Pre-init: Removing localStorage key:', key);
                    localStorage.removeItem(key);
                }
            });
        } catch (error) {
            console.warn('[AgentforceChat] Error clearing localStorage:', error);
        }

        console.log('[AgentforceChat] Storage cleared, ready for fresh init');
    }

    /**
     * Handle projection request from inline container
     * Called when container detects an active conversation on page load
     */
    _handleProjectChatRequest(event) {
        const { containerId } = event.detail || {};
        console.log('[AgentforceChat] Projection request received from container:', containerId);

        // Reset projection state to allow fresh projection
        this._containerElement = null;
        this._projectionComplete = false;
        this._projectionAttempts = 0;
        this._inFabModeOverride = false;

        // Hide FAB and project the chat
        this._updateFabVisibility(true);
        this._projectChatToContainer();
    }

    // ==================== ACTIVITY TRACKING ====================

    /**
     * Generate a unique session ID for activity tracking
     */
    _generateSessionId() {
        const timestamp = Date.now().toString(36);
        const randomPart = Math.random().toString(36).substring(2, 9);
        return `af-${timestamp}-${randomPart}`;
    }

    /**
     * Register Embedded Service event listeners for activity tracking
     * Called when onEmbeddedMessagingReady fires
     */
    _setupActivityEventListeners() {
        // This can legitimately run more than once per page load - e.g. the
        // "existing chat, skip bootstrap.init()" fast path sets these up,
        // then finds the conversation already ended and triggers a real
        // re-init, whose own onEmbeddedMessagingReady calls this again.
        // Without clearing first, each pass leaves its window listeners
        // behind (only the latest is tracked for cleanup), so every
        // subsequent SDK event gets handled twice - duplicate SESSION_STARTED/
        // MESSAGE_RECEIVED activity events, double console logs, and a second
        // session ID generated for the same visit.
        this._cleanupActivityEventListeners();

        console.log('[AgentforceChat] Setting up activity event listeners');

        // Generate session ID when setting up listeners
        if (!this._sessionId) {
            this._sessionId = this._generateSessionId();
            console.log('[AgentforceChat] Generated session ID:', this._sessionId);
        }

        // Conversation events
        this._registerEmbeddedEvent('onEmbeddedMessagingConversationStarted', (event) => {
            // Log full event detail to see what Salesforce provides
            console.log('[AgentforceChat] Conversation started event received');
            console.log('[AgentforceChat] Event detail:', JSON.stringify(event?.detail));
            console.log('[AgentforceChat] Full event:', event);

            // Try multiple possible field names for the conversation/session ID
            const detail = event?.detail || {};
            const conversationId = detail.conversationId ||
                                   detail.messagingSessionId ||
                                   detail.sessionId ||
                                   detail.id ||
                                   detail.conversationIdentifier;

            console.log('[AgentforceChat] Extracted conversationId:', conversationId);

            // Store the real Salesforce conversation ID
            this._conversationId = conversationId;

            // Store in sessionStorage for cross-component access (survives SPA navigation)
            if (conversationId) {
                sessionStorage.setItem('agentforce_conversation_id', conversationId);
                console.log('[AgentforceChat] Stored conversationId in sessionStorage:', conversationId);
            } else {
                console.warn('[AgentforceChat] No conversationId found in event detail');
            }

            // Reset the ended flag since we have a new active conversation
            this._conversationEnded = false;

            this._publishActivityEvent('SESSION_STARTED', {
                source: 'embedded_service',
                conversationId: conversationId
            });
        });

        this._registerEmbeddedEvent('onEmbeddedMessagingConversationClosed', () => {
            console.log('[AgentforceChat] Conversation closed event received');
            this._publishActivityEvent('SESSION_ENDED', {
                source: 'embedded_service',
                conversationId: this._conversationId,
                messageCount: this._messageCount
            });
            // Reset for next session and mark conversation as ended (Bug 2 fix)
            this._sessionId = null;
            this._conversationId = null;
            this._messageCount = 0;
            if (this._clearingForNewSearchUntil && Date.now() < this._clearingForNewSearchUntil) {
                // We closed it ourselves to start a new search conversation - the new one
                // is already being launched, so this must not trigger the reset path.
                console.log('[AgentforceChat] Conversation closed by our own clearSession for a new search - not marking as ended');
                sessionStorage.removeItem('agentforce_conversation_id');
                return;
            }
            this._conversationEnded = true;
            // Clear sessionStorage
            sessionStorage.removeItem('agentforce_conversation_id');
            console.log('[AgentforceChat] Marked conversation as ended, will reset on next chat start');
        });

        // Message events - onEmbeddedMessageSent fires for all messages (user, bot, rep)
        this._registerEmbeddedEvent('onEmbeddedMessageSent', (event) => {
            this._messageCount++;
            const detail = event?.detail || {};
            const sender = detail.sender || 'unknown';

            // Log full detail to find messagingSessionId
            console.log('[AgentforceChat] onEmbeddedMessageSent detail:', JSON.stringify(detail));

            // Try to extract messagingSessionId from message event
            const messagingSessionId = detail.messagingSessionId ||
                                       detail.conversationId ||
                                       detail.sessionId ||
                                       detail.id;
            if (messagingSessionId && !this._conversationId) {
                console.log('[AgentforceChat] Found messagingSessionId from message event:', messagingSessionId);
                this._conversationId = messagingSessionId;
                sessionStorage.setItem('agentforce_conversation_id', messagingSessionId);
            }

            // Determine event type based on sender
            const eventType = sender === 'EndUser' ? 'MESSAGE_SENT' : 'MESSAGE_RECEIVED';

            this._publishActivityEvent(eventType, {
                sender: sender,
                messageCount: this._messageCount
            });
        });

        // Link click events
        this._registerEmbeddedEvent('onEmbeddedMessageLinkClicked', (event) => {
            const detail = event?.detail || {};
            this._publishActivityEvent('LINK_CLICK', {
                url: detail.url,
                linkText: detail.linkText
            });
        });

        // UI events - window state changes
        this._registerEmbeddedEvent('onEmbeddedMessagingWindowMinimized', () => {
            this._publishActivityEvent('WINDOW_MINIMIZED', {});
        });

        this._registerEmbeddedEvent('onEmbeddedMessagingWindowMaximized', () => {
            this._publishActivityEvent('WINDOW_MAXIMIZED', {});
        });

        this._registerEmbeddedEvent('onEmbeddedMessagingWindowClosed', () => {
            this._publishActivityEvent('WINDOW_CLOSED', {});
        });

        // FAB button click
        this._registerEmbeddedEvent('onEmbeddedMessagingButtonClicked', () => {
            this._publishActivityEvent('FAB_CLICKED', {});
        });

        console.log('[AgentforceChat] Activity event listeners registered');
    }

    /**
     * Register an Embedded Service event handler (with cleanup tracking)
     */
    _registerEmbeddedEvent(eventName, handler) {
        // Wrap handler to catch errors
        const wrappedHandler = (event) => {
            try {
                handler(event);
            } catch (error) {
                console.error(`[AgentforceChat] Error in ${eventName} handler:`, error);
            }
        };

        // Store for cleanup
        this._embeddedEventHandlers[eventName] = wrappedHandler;

        // Register with window
        window.addEventListener(eventName, wrappedHandler);
        console.log(`[AgentforceChat] Registered ${eventName} listener`);
    }

    /**
     * Publish an activity event via LMS
     */
    _publishActivityEvent(eventType, data = {}) {
        // Generate session ID if not present
        if (!this._sessionId) {
            this._sessionId = this._generateSessionId();
        }

        const message = {
            sessionId: this._sessionId,
            eventType: eventType,
            timestamp: Date.now(),
            data: JSON.stringify(data)
        };

        console.log('[AgentforceChat] Publishing activity event:', eventType, message);

        try {
            publish(this.messageContext, AGENTFORCE_SESSION_CHANNEL, message);
        } catch (error) {
            console.error('[AgentforceChat] Error publishing activity event:', error);
        }
    }

    /**
     * Clean up activity event listeners
     */
    _cleanupActivityEventListeners() {
        Object.entries(this._embeddedEventHandlers).forEach(([eventName, handler]) => {
            window.removeEventListener(eventName, handler);
            console.log(`[AgentforceChat] Removed ${eventName} listener`);
        });
        this._embeddedEventHandlers = {};
    }

    // ==================== LMS SUBSCRIPTION ====================

    /**
     * Subscribe to LMS channel for incoming messages (e.g., FLOW_COMPLETED)
     */
    _subscribeToLMS() {
        if (this._lmsSubscription) {
            return; // Already subscribed
        }

        this._lmsSubscription = subscribe(
            this.messageContext,
            AGENTFORCE_SESSION_CHANNEL,
            (message) => this._handleLMSMessage(message)
        );
        console.log('[AgentforceChat] Subscribed to LMS channel');
    }

    /**
     * Handle incoming LMS messages
     */
    _handleLMSMessage(message) {
        const { eventType, data } = message;
        console.log('[AgentforceChat] Received LMS message:', eventType);

        if (eventType === 'FLOW_COMPLETED') {
            this._handleFlowCompleted(message);
        }
    }

    /**
     * Handle FLOW_COMPLETED event from flow container
     * Publishes activity event and optionally sends message to agent
     */
    _handleFlowCompleted(message) {
        let data = {};
        try {
            data = typeof message.data === 'string' ? JSON.parse(message.data) : message.data;
        } catch (e) {
            console.error('[AgentforceChat] Error parsing FLOW_COMPLETED data:', e);
        }

        const { flowApiName, conversationId, sendMessage, completionMessage } = data;
        console.log('[AgentforceChat] Flow completed:', flowApiName, 'conversationId:', conversationId);

        // Publish activity event for tracking
        this._publishActivityEvent('FLOW_COMPLETED', {
            flowApiName: flowApiName,
            conversationId: conversationId
        });

        // Optionally send message to agent
        if (sendMessage && completionMessage) {
            const utilAPI = window.embeddedservice_bootstrap?.utilAPI;
            if (utilAPI?.sendTextMessage) {
                console.log('[AgentforceChat] Sending flow completion message to agent:', completionMessage);
                try {
                    utilAPI.sendTextMessage(completionMessage);
                } catch (error) {
                    console.error('[AgentforceChat] Error sending flow completion message:', error);
                }
            }
        }
    }

    // ==================== PUBLIC API ====================

    @api
    launchChat() {
        const utilAPI = window.embeddedservice_bootstrap?.utilAPI;
        if (utilAPI?.launchChat) {
            Promise.resolve(utilAPI.launchChat()).catch((error) => {
                console.warn('[AgentforceChat] Public launchChat() rejected:', error);
            });
        }
    }

    @api
    isInitialized() {
        return this._bootstrapInitialized;
    }
}

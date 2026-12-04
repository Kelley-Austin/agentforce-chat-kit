import { LightningElement, api, track } from 'lwc';

/**
 * @description Agentforce Chat Inline Container
 * A target container for projecting the Agentforce chat UI.
 *
 * Place this component on any page where you want the chat to appear inline.
 * The main agentforceChat component will detect this container and project
 * the chat UI into it.
 *
 * If no container exists on the page, the chat will appear in floating (FAB) mode.
 *
 * CONFIGURATION:
 * Configure via the Custom Property Editor (CPE) in Experience Builder.
 * The CPE provides full configuration for display, appearance, branding, and search settings.
 */
export default class AgentforceChatInlineContainer extends LightningElement {
    // Use Light DOM so the projected chat content can be styled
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
        this._applyConfig();
    }

    // Default configuration values
    static DEFAULTS = {
        height: 600,
        // 'fixed' = always `height` px. 'fill' = stretch so the chat's bottom meets
        // the site footer (zoomed-out / tall monitors left a big empty band under a
        // fixed-height chat), never smaller than `minHeight`.
        heightMode: 'fixed',
        minHeight: 600,
        widthPercent: 100,
        showWelcomeScreen: true,
        showPoweredBy: true,
        poweredByText: 'Powered by Agentforce',
        gradientStartColor: '#e8f4fd',
        gradientMidColor: '#f5f9fc',
        gradientEndColor: '#ffffff',
        welcomeTitle: 'How can Agentforce help?',
        welcomeTitleColor: '#032d60',
        calloutWord: 'Agentforce',
        calloutColor: '#0176d3',
        calloutBold: true,
        calloutItalic: false,
        calloutFontWeight: '700',
        welcomeMessage: 'Ask questions, get personalized answers, and take action with Agentforce.',
        agentPrimaryColor: '#0176d3',
        sendButtonColor: '#0176d3',
        loadingMessageLine1: 'Connecting you to our AI Agent!',
        loadingMessageLine2: 'We\'ll be right with you',
        autoDetectSearchQuery: false,
        searchPagePath: '/global-search',
        searchQueryParam: 'term',
        searchStartsNewChat: true
    };

    // Internal tracked config (merged from CPE or @api properties)
    @track _config = { ...AgentforceChatInlineContainer.DEFAULTS };
    _configApplied = false;

    // heightMode 'fill': computed wrapper height (px) - see _fitHeightToFooter
    _fillHeight = null;
    _fillHeightStarted = false;
    _fillResizeHandler = null;

    // Internal state
    _containerId = null;
    _isWelcomeVisible = true;
    _inputMessage = '';
    // Outer visibility (whole widget shown/hidden), independent of the
    // welcome/loading/chat state above - controlled from outside via
    // window.__agentforceChatInlineContainer.showContainer()/hideContainer()
    // (e.g. by agentforceStartChatButton's AI Support / Search Results tabs).
    // Kept in the DOM and toggled with CSS only, never lwc:if-removed, so
    // the bootstrap/projection state this component and agentforceChat.js
    // rely on never gets torn down.
    _isContainerVisible = true;
    _pendingPositionNotify = false;

    // Loading state
    _isLoadingVisible = false;
    _loadingProgress = 0; // 0-100
    _isCompleting = false;
    _loadingMessage = null; // null = use config values

    // ==================== LIFECYCLE ====================

    connectedCallback() {
        // Apply configuration (from CPE or @api properties)
        this._applyConfig();

        // Guard against duplicate registration: the parent tab layout (forceCommunity:tabLayout,
        // an Aura component) can mount more than one live instance of this component at once
        // (e.g. a hidden variant behind an inactive tab), each firing connectedCallback within
        // milliseconds of each other. Without this guard, whichever instance connects LAST wins
        // the shared window.__agentforceChatInlineContainer registration and silently orphans
        // the other - the core agentforceChat component then only ever talks to one of them,
        // while both instances independently run active-conversation/search-detection logic.
        // First-to-connect keeps the registration; later instances become no-ops.
        const existing = window.__agentforceChatInlineContainer;
        if (existing?.hostElement && existing.hostElement !== this && existing.hostElement.isConnected) {
            console.log('[AgentforceChatInlineContainer] Another live instance is already registered, skipping duplicate registration');
            this._isDuplicateInstance = true;
            return;
        }

        // Generate unique container ID
        this._containerId = 'agentforce-inline-container-' + Date.now() + '-' + Math.random().toString(36).substring(2, 9);

        // Register this container globally so the core component can find it
        window.__agentforceChatInlineContainer = {
            id: this._containerId,
            hostElement: this, // Lets a later duplicate instance check whether we're still connected
            element: null, // Will be set in renderedCallback
            showChat: () => this._showChat(),
            hideWelcome: () => this._hideWelcome(),
            showWelcome: () => this._showWelcome(),
            reset: () => this._reset(),
            getInputMessage: () => this._inputMessage,
            // Outer show/hide, used by agentforceStartChatButton's tabs
            showContainer: () => this._showContainer(),
            hideContainer: () => this._hideContainer(),
            isContainerVisible: () => this._isContainerVisible,
            // Lets the core component leave room for the footer below the chat overlay
            hasPoweredByFooter: () => this.showPoweredBy,
            // Loading screen methods
            showLoading: () => this._showLoading(),
            updateLoadingProgress: (percent, message) => this._updateLoadingProgress(percent, message),
            completeLoading: (callback) => this._completeLoading(callback),
            hideLoading: () => this._hideLoading(),
            // Share search config so core component can auto-detect
            searchConfig: {
                autoDetectSearchQuery: this._config.autoDetectSearchQuery,
                searchPagePath: this._config.searchPagePath,
                searchQueryParam: this._config.searchQueryParam,
                searchStartsNewChat: this._config.searchStartsNewChat
            }
        };

        console.log('[AgentforceChatInlineContainer] Registered container:', this._containerId);

        // Check if there's already an active conversation to display
        // This handles navigation from FAB mode or other inline pages
        this._checkForActiveConversation();

        // Check for search query if on search page
        this._detectSearchQuery();
    }

    renderedCallback() {
        // Update the element reference
        const container = document.getElementById(this._containerId);
        if (container && window.__agentforceChatInlineContainer) {
            window.__agentforceChatInlineContainer.element = container;
        }

        // heightMode 'fill' needs the rendered layout to measure - starts once
        this._startFillHeight();

        // The projected chat (#embedded-messaging) is position:fixed and only
        // repositions itself on window scroll/resize (see agentforceChat.js
        // _updateChatPosition, wired up in _projectChatToContainer) - it has
        // no way to know our wrapper's display just changed. A synthetic
        // window resize event was tried here to force a recompute, but it
        // also reached the Embedded Service bootstrap SDK's own resize
        // handling and broke chat loading entirely - reverted. This calls
        // agentforceChat.js's own _updateChatPosition() directly instead
        // (via the narrow window.__agentforceChatCoreInstance.updatePosition
        // hook), which only re-runs our own positioning code and touches
        // nothing else on the page.
        if (this._pendingPositionNotify) {
            this._pendingPositionNotify = false;
            // eslint-disable-next-line @lwc/lwc/no-async-operation
            requestAnimationFrame(() => {
                window.__agentforceChatCoreInstance?.updatePosition?.();
            });
        }
    }

    disconnectedCallback() {
        if (this._fillResizeHandler) {
            window.removeEventListener('resize', this._fillResizeHandler);
            this._fillResizeHandler = null;
            this._fillHeightStarted = false;
        }
        // A duplicate instance never registered itself, so there's nothing to clean up
        if (this._isDuplicateInstance) {
            return;
        }
        // Clean up global registration
        if (window.__agentforceChatInlineContainer?.id === this._containerId) {
            window.__agentforceChatInlineContainer = null;
            console.log('[AgentforceChatInlineContainer] Unregistered container');
        }
    }

    // ==================== CONFIGURATION ====================

    /**
     * Apply configuration from CPE (configJson)
     */
    _applyConfig() {
        if (this._configApplied) {
            return;
        }

        // Start with defaults
        let config = { ...AgentforceChatInlineContainer.DEFAULTS };

        // Apply configJson from CPE if provided
        if (this.configJson) {
            try {
                const parsed = typeof this.configJson === 'string'
                    ? JSON.parse(this.configJson)
                    : this.configJson;
                config = { ...config, ...parsed };
                console.log('[AgentforceChatInlineContainer] Applied config from CPE:', config);
            } catch (e) {
                console.error('[AgentforceChatInlineContainer] Failed to parse configJson:', e);
            }
        }

        this._config = config;
        this._configApplied = true;
    }

    // ==================== ACTIVE CONVERSATION DETECTION ====================

    /**
     * Check if there's already an active conversation that should be displayed
     * This handles navigation from FAB mode or between inline pages
     */
    _checkForActiveConversation() {
        // Short delay to let the page settle
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => {
            this._detectAndProjectActiveConversation();
        }, 300);
    }

    /**
     * Detect if embedded-messaging has an active conversation and project it
     */
    _detectAndProjectActiveConversation() {
        const embeddedMessaging = document.getElementById('embedded-messaging');
        if (!embeddedMessaging) {
            console.log('[AgentforceChatInlineContainer] No embedded-messaging element found');
            return;
        }

        // Check if chat iframe exists and is maximized (active conversation)
        const iframe = embeddedMessaging.querySelector('iframe[name="embeddedMessagingFrame"]');
        const isMaximized = iframe?.classList.contains('isMaximized');

        // If the previous conversation was explicitly ended (ESW's own
        // onEmbeddedMessagingConversationClosed handler sets this - see
        // agentforceChat.js), the leftover #embedded-messaging DOM from that
        // ended conversation still matches generic [class*="message"] selectors
        // below even though there's nothing active to project. Without this
        // guard, revisiting the search page after ending a conversation hid the
        // welcome screen and projected the stale/ended widget instead of
        // letting the next search start a genuinely fresh chat.
        const conversationEnded = sessionStorage.getItem('agentforce_conversation_ended') === 'true';

        // Also check for any chat content as backup indicator
        const hasContent = !conversationEnded && (
            embeddedMessaging.querySelector('[class*="conversation"]') ||
            embeddedMessaging.querySelector('[class*="message"]') ||
            (iframe && iframe.offsetHeight > 0)
        );

        console.log('[AgentforceChatInlineContainer] Active conversation check:', {
            hasEmbeddedMessaging: true,
            hasIframe: !!iframe,
            isMaximized,
            conversationEnded,
            hasContent
        });

        if (isMaximized || hasContent) {
            console.log('[AgentforceChatInlineContainer] Active conversation detected, hiding welcome and projecting');

            // Hide welcome screen
            this._hideWelcome();

            // Dispatch event to trigger projection from core component
            // Use a custom event that the core component listens for
            document.dispatchEvent(new CustomEvent('agentforceProjectChat', {
                detail: { containerId: this._containerId },
                bubbles: true,
                composed: true
            }));
        }
    }

    // ==================== SEARCH DETECTION ====================

    /**
     * Detect if on a search page and extract the search query
     */
    _detectSearchQuery() {
        if (!this._config.autoDetectSearchQuery) {
            return;
        }

        const searchPath = this._config.searchPagePath;
        const queryParam = this._config.searchQueryParam;
        const currentPath = window.location.pathname;
        const isSearchPage = currentPath.includes(searchPath);

        console.log('[AgentforceChatInlineContainer] Checking for search query:', {
            currentPath,
            searchPagePath: searchPath,
            isSearchPage
        });

        if (isSearchPage) {
            // Try to get query from URL parameter
            const urlParams = new URLSearchParams(window.location.search);
            let searchQuery = urlParams.get(queryParam);

            // Also check for path-based search (e.g., /global-search/my%20query)
            if (!searchQuery && currentPath.includes(searchPath + '/')) {
                const pathParts = currentPath.split(searchPath + '/');
                if (pathParts.length > 1) {
                    searchQuery = decodeURIComponent(pathParts[1].split('/')[0]);
                }
            }

            if (searchQuery) {
                console.log('[AgentforceChatInlineContainer] Found search query:', searchQuery);
                this._inputMessage = searchQuery;

                // Auto-send after a short delay to let chat initialize
                // eslint-disable-next-line @lwc/lwc/no-async-operation
                setTimeout(() => {
                    // This component can mount twice in quick succession on some
                    // pages (e.g. inside a tab layout) - if THIS instance was
                    // disconnected before the timer fired, dispatching now would
                    // go nowhere (a disconnected element's event doesn't bubble
                    // anywhere useful) while still consuming the dedup guard
                    // below and blocking the still-connected instance's attempt.
                    if (!this.isConnected) {
                        console.log('[AgentforceChatInlineContainer] Disconnected before auto-send fired, skipping');
                        return;
                    }
                    this._autoSendSearchQuery(searchQuery);
                // Was 1500ms. The chat SDK only starts loading once this chatstart is
                // dispatched, so this delay was dead time on every first open. The
                // 5s duplicate-dispatch window in _autoSendSearchQuery still covers
                // the double-mount case this delay used to absorb. 150ms (not 0) leaves
                // a small gap so this doesn't race the core component's own startup.
                }, 150);
            }
        }
    }

    /**
     * Auto-send the search query to the chat
     */
    _autoSendSearchQuery(query) {
        // Guard against dispatching twice for the same query on the same page load.
        // Some rendering paths mount this component more than once during
        // hydration, which would otherwise schedule two independent
        // _autoSendSearchQuery calls and send the same message twice.
        //
        // This guard must expire: window.__agentforceLastAutoSentQuery previously never
        // reset, so re-visiting (or re-testing) the exact same search query later in the
        // same tab always found it "already sent" and silently skipped dispatching -
        // even when the earlier attempt itself never actually fired (e.g. this component
        // disconnected before its own 1500ms auto-send timer ran, per the "Disconnected
        // before auto-send fired" log above). A few seconds is enough to cover the
        // simultaneous-mount case this guard exists for, without blocking a genuine later
        // page load/retry for the same query.
        const DEDUPE_WINDOW_MS = 15000;
        const last = window.__agentforceLastAutoSentQuery;
        if (last && last.query === query && (Date.now() - last.at) < DEDUPE_WINDOW_MS) {
            console.log('[AgentforceChatInlineContainer] Already auto-sent this query recently, skipping duplicate dispatch');
            return;
        }
        window.__agentforceLastAutoSentQuery = { query, at: Date.now() };

        console.log('[AgentforceChatInlineContainer] Auto-sending search query:', query);

        // Dispatch chatstart event with the search query
        this.dispatchEvent(new CustomEvent('chatstart', {
            detail: {
                message: query,
                isSearchQuery: true,
                searchStartsNewChat: this._config.searchStartsNewChat
            },
            bubbles: true,
            composed: true
        }));

        // Hide welcome screen
        this._hideWelcome();
    }

    // ==================== COMPUTED PROPERTIES ====================

    get containerId() {
        return this._containerId;
    }

    get wrapperClass() {
        return this._isContainerVisible
            ? 'agentforce-inline-wrapper'
            : 'agentforce-inline-wrapper is-hidden';
    }

    get wrapperStyle() {
        const h = this._config.heightMode === 'fill' && this._fillHeight
            ? this._fillHeight
            : this._config.height;
        const w = this._config.widthPercent;
        let style = `height: ${h}px; width: ${w}%;`;
        if (w < 100) {
            style += ' margin: 0 auto;';
        }
        return style;
    }

    get containerStyle() {
        return `--gradient-start: ${this._config.gradientStartColor}; --gradient-mid: ${this._config.gradientMidColor}; --gradient-end: ${this._config.gradientEndColor};`;
    }

    get showPoweredBy() {
        return this._config.showPoweredBy !== false;
    }

    get poweredByText() {
        return this._config.poweredByText;
    }

    get isWelcomeVisible() {
        return this._isWelcomeVisible && this._config.showWelcomeScreen !== false && !this._isLoadingVisible;
    }

    get isLoadingVisible() {
        return this._isLoadingVisible;
    }

    get loadingAvatarStyle() {
        const color = this._config.agentPrimaryColor;
        // Create a semi-transparent version of the primary color for the background
        const rgb = this._hexToRgb(color);
        const bgColor = rgb ? `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.15)` : 'rgba(1, 118, 211, 0.15)';
        return `--loading-avatar-bg: ${bgColor}; --fill-gradient: linear-gradient(135deg, ${color} 0%, ${this._darkenColor(color, 40)} 100%);`;
    }

    get avatarFillStyle() {
        return `--fill-percent: ${this._loadingProgress}%;`;
    }

    get loadingMessage() {
        // If custom message set, use it; otherwise build from config
        if (this._loadingMessage) {
            return this._loadingMessage;
        }
        return `${this._config.loadingMessageLine1}\n${this._config.loadingMessageLine2}`;
    }

    get loadingMessageStyle() {
        return `color: ${this._config.welcomeTitleColor};`;
    }

    get isSendDisabled() {
        return !this._inputMessage || this._inputMessage.trim() === '';
    }

    get inputMessage() {
        return this._inputMessage;
    }

    get welcomeTitleStyle() {
        return `color: ${this._config.welcomeTitleColor};`;
    }

    get calloutStyle() {
        let style = `color: ${this._config.calloutColor};`;
        if (this._config.calloutBold) {
            style += ` font-weight: ${this._config.calloutFontWeight || '700'};`;
        }
        if (this._config.calloutItalic) {
            style += ' font-style: italic;';
        }
        return style;
    }

    get agentIconStyle() {
        const color = this._config.agentPrimaryColor;
        return `background: linear-gradient(135deg, ${color} 0%, ${this._darkenColor(color, 40)} 100%);`;
    }

    get sendButtonStyle() {
        if (this.isSendDisabled) {
            return '';
        }
        return `background-color: ${this._config.sendButtonColor};`;
    }

    /**
     * Parses the welcome title and splits it into parts for rendering
     */
    get titleParts() {
        const title = this._config.welcomeTitle || '';
        const callout = this._config.calloutWord || '';

        if (!callout) {
            return [{ text: title, isCallout: false }];
        }

        const lowerTitle = title.toLowerCase();
        const lowerCallout = callout.toLowerCase();
        const index = lowerTitle.indexOf(lowerCallout);

        if (index === -1) {
            return [{ text: title, isCallout: false }];
        }

        const parts = [];
        if (index > 0) {
            parts.push({ text: title.substring(0, index), isCallout: false });
        }
        parts.push({
            text: title.substring(index, index + callout.length),
            isCallout: true
        });
        if (index + callout.length < title.length) {
            parts.push({
                text: title.substring(index + callout.length),
                isCallout: false
            });
        }
        return parts;
    }

    get displayWelcomeMessage() {
        return this._config.welcomeMessage;
    }

    // ==================== EVENT HANDLERS ====================

    handleInputChange(event) {
        this._inputMessage = event.target.value;
    }

    handleKeyUp(event) {
        if (event.key === 'Enter' && !this.isSendDisabled) {
            this.handleSendMessage();
        }
    }

    handleSendMessage() {
        if (this.isSendDisabled) {
            return;
        }

        const messageText = this._inputMessage.trim();
        console.log('[AgentforceChatInlineContainer] User sent message:', messageText);

        // Dispatch event to notify the core component
        this.dispatchEvent(new CustomEvent('chatstart', {
            detail: { message: messageText },
            bubbles: true,
            composed: true
        }));

        // Hide welcome screen
        this._hideWelcome();
    }

    // ==================== INTERNAL METHODS ====================

    _hideWelcome() {
        console.log('[AgentforceChatInlineContainer] _hideWelcome called, setting _isWelcomeVisible = false');
        this._isWelcomeVisible = false;
        this._inputMessage = '';
    }

    _showWelcome() {
        this._isWelcomeVisible = true;
        this._inputMessage = '';
    }

    _showChat() {
        this._isWelcomeVisible = false;
    }

    _showContainer() {
        this._isContainerVisible = true;
        this._pendingPositionNotify = true;
        // Layout above/below changes when switching tabs - refit after it settles
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        requestAnimationFrame(() => this._fitHeightToFooter());
    }

    // ==================== FILL-TO-FOOTER HEIGHT ====================

    /**
     * heightMode 'fill': size the wrapper so its bottom sits right above whatever
     * content follows it, ending at the site footer. The page body has
     * min-height = viewport height, so on zoom-out / tall monitors a fixed-height
     * chat left a growing empty band above the footer.
     *
     * height = (page body top + viewport height) - wrapper top - content below the
     * wrapper, measured with the body's min-height temporarily disabled so the
     * stretch we're trying to fill isn't counted as "content below". Based on the
     * viewport (same reference as the body's min-height), not on the footer's
     * current position, so growing the chat can't push the footer and feed back.
     * Validated live in the console on 2026-10-19. Falls back to the fixed height
     * if the site's body/footer elements aren't found.
     */
    _fitHeightToFooter() {
        if (this._config.heightMode !== 'fill' || !this._isContainerVisible) {
            return;
        }
        const container = document.getElementById(this._containerId);
        const wrapper = container?.closest('.agentforce-inline-wrapper');
        const body = document.querySelector('section.x7s-theme__body');
        const footer = document.querySelector('footer.x7s-theme__footer');
        if (!wrapper || !body || !footer || !wrapper.offsetHeight) {
            return;
        }
        const docTop = (el) => el.getBoundingClientRect().top + window.scrollY;

        const prevMinHeight = body.style.minHeight;
        body.style.minHeight = '0px';
        const below = docTop(footer) - (docTop(wrapper) + wrapper.offsetHeight);
        body.style.minHeight = prevMinHeight;

        const minHeight = Number(this._config.minHeight) || AgentforceChatInlineContainer.DEFAULTS.minHeight;
        const target = Math.max(minHeight, Math.round(docTop(body) + window.innerHeight - docTop(wrapper) - below));
        if (Math.abs((this._fillHeight || 0) - target) > 1) {
            this._fillHeight = target;
            // The projected chat follows the wrapper's size - nudge it like a show/hide
            this._pendingPositionNotify = true;
        }
    }

    _startFillHeight() {
        if (this._config.heightMode !== 'fill' || this._fillHeightStarted) {
            return;
        }
        this._fillHeightStarted = true;
        // Browser zoom also fires resize
        this._fillResizeHandler = () => this._fitHeightToFooter();
        window.addEventListener('resize', this._fillResizeHandler);
        this._fitHeightToFooter();
        // Banner images / late components can shift the layout after first render
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => this._fitHeightToFooter(), 1500);
    }

    _hideContainer() {
        this._isContainerVisible = false;
        this._pendingPositionNotify = true;
    }

    /**
     * Reset the container to initial state (show welcome screen)
     * Called when chat is ended/minimized in inline mode
     */
    _reset() {
        console.log('[AgentforceChatInlineContainer] Resetting to welcome screen');
        this._isWelcomeVisible = true;
        this._inputMessage = '';
    }

    _darkenColor(hex, percent) {
        hex = hex.replace('#', '');
        let r = parseInt(hex.substring(0, 2), 16);
        let g = parseInt(hex.substring(2, 4), 16);
        let b = parseInt(hex.substring(4, 6), 16);
        r = Math.max(0, Math.floor(r * (1 - percent / 100)));
        g = Math.max(0, Math.floor(g * (1 - percent / 100)));
        b = Math.max(0, Math.floor(b * (1 - percent / 100)));
        return '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
    }

    _hexToRgb(hex) {
        hex = hex.replace('#', '');
        if (hex.length === 3) {
            hex = hex.split('').map(c => c + c).join('');
        }
        const result = /^([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
        return result ? {
            r: parseInt(result[1], 16),
            g: parseInt(result[2], 16),
            b: parseInt(result[3], 16)
        } : null;
    }

    // ==================== LOADING SCREEN METHODS ====================

    /**
     * Show the loading screen (replaces welcome screen)
     */
    _showLoading() {
        console.log('[AgentforceChatInlineContainer] Showing loading screen');
        this._isWelcomeVisible = false;
        this._isLoadingVisible = true;
        this._loadingProgress = 0;
        this._isCompleting = false;
        this._loadingMessage = null; // Use config values via getter
    }

    /**
     * Update the loading progress (0-100)
     * @param {number} percent - Progress percentage (0-100)
     * @param {string} message - Optional message to display
     */
    _updateLoadingProgress(percent, message) {
        console.log('[AgentforceChatInlineContainer] Loading progress:', percent + '%');
        this._loadingProgress = Math.min(100, Math.max(0, percent));
        if (message) {
            this._loadingMessage = message;
        }
    }

    /**
     * Complete the loading animation quickly and invoke callback when done
     * @param {function} callback - Function to invoke when animation completes
     */
    _completeLoading(callback) {
        console.log('[AgentforceChatInlineContainer] Completing loading animation');
        this._isCompleting = true;
        this._loadingProgress = 100;

        // Wait for the fill animation to complete, then hide and invoke callback
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => {
            this._hideLoading();
            if (callback && typeof callback === 'function') {
                callback();
            }
        }, 600); // Match the CSS transition duration
    }

    /**
     * Hide the loading screen
     */
    _hideLoading() {
        console.log('[AgentforceChatInlineContainer] Hiding loading screen');
        this._isLoadingVisible = false;
        this._loadingProgress = 0;
        this._isCompleting = false;
    }
}
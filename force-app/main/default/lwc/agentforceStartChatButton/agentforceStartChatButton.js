import { LightningElement, api } from 'lwc';
// Permission-set-toggle feature disabled - see handleAiClick/handleSearchClick below.
// import grantSearchResultsPermission from '@salesforce/apex/SearchResultsPermissionController.grantSearchResultsPermission';
// import revokeSearchResultsPermission from '@salesforce/apex/SearchResultsPermissionController.revokeSearchResultsPermission';

// Community Branding Sets (used by Aura-based Experience Builder templates -
// this button lives in a forceCommunity:tabLayout page, see
// project_agentforce_tab_button_architecture memory) expose their brand
// color to LWCs as a CSS custom property following the --lwc-<token>
// naming convention. LWR sites instead expose it under --dxp-g-brand.
// CSS custom properties pierce shadow DOM boundaries, so reading them via
// getComputedStyle picks up whatever Experience Builder's Theme panel is
// currently set to - if the admin changes the community's brand color, the
// tab follows it automatically without a code change. When neither is
// present (e.g. no branding set configured), buttonColor is used as-is.
const THEME_BRAND_COLOR_PROPERTIES = ['--lwc-brandPrimaryColor', '--dxp-g-brand'];

// Must match the class name used in the site's Head Markup <style> rule
const SHOW_SEARCH_RESULTS_CLASS = 'show-search-results';

/**
 * @description Agentforce AI Support / Search Results Toggle
 * Renders two tabs ("AI Support" and "Search Results") that both live on
 * the same page as agentforceChatInlineContainer. Clicking a tab doesn't
 * navigate anywhere - it just shows/hides that inline chat container via
 * its window.__agentforceChatInlineContainer registration (set up by
 * agentforceChatInlineContainer.js), and the clicked tab becomes the
 * active/red one.
 */
export default class AgentforceStartChatButton extends LightningElement {
    @api activeLabel = 'AI Support';
    @api buttonLabel = 'Search Results';
    @api buttonColor = '#f05918';
    @api inactiveColor = '#3e3e3c';
    // Boolean @api properties must default to false (LWC1099), so this is
    // phrased as the non-default case: leave OFF for the (default) AI
    // Support-active start state, turn ON to start on Search Results.
    @api startWithSearchResultsActive = false;

    // Deprecated - unused now that both tabs toggle a same-page container
    // instead of navigating. Kept declared only because the platform won't
    // let a targetConfig property be removed once a component using it is
    // published (see project_agentforce_tab_button_architecture memory).
    @api targetPath = '';
    @api searchPagePath = '/global-search';
    @api queryParam = 'term';
    @api appendTermAsPathSegment = false;
    @api hideWhenNoQuery = false;
    @api isActive = false;

    _activeTab = 'ai';
    _syncRetries = 0;
    _themeColor;

    connectedCallback() {
        this._activeTab = this.startWithSearchResultsActive ? 'search' : 'ai';
        this._themeColor = this._resolveThemeColor();
        this._syncContainerVisibility();
        this._syncSearchResultsVisibility();
    }

    disconnectedCallback() {
        // The site navigates without a page reload, so a class left on <body>
        // would carry over to the next search page visit
        document.body.classList.remove(SHOW_SEARCH_RESULTS_CLASS);
    }

    // The standard search results / ideas / rich text components are hidden by a
    // Head Markup <style> rule unless <body> has this class, so they stay hidden
    // from first paint (no flash before this LWC loads) and only show on the
    // Search Results tab.
    _syncSearchResultsVisibility() {
        document.body.classList.toggle(SHOW_SEARCH_RESULTS_CLASS, this._activeTab === 'search');
    }

    // Reads the community's brand color straight from the CSS custom
    // property Experience Builder's Theme/Branding Set injects, so this
    // component doesn't need to hardcode a color per community. Falls back
    // to buttonColor (the manually configured, confirmed-correct default)
    // when no theme value is found.
    _resolveThemeColor() {
        if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
            return this.buttonColor;
        }
        const sources = [this.template?.host, document.documentElement].filter(Boolean);
        for (const source of sources) {
            const computed = window.getComputedStyle(source);
            for (const property of THEME_BRAND_COLOR_PROPERTIES) {
                const value = computed.getPropertyValue(property)?.trim();
                if (value) {
                    return value;
                }
            }
        }
        return this.buttonColor;
    }

    // The chat container may not have registered itself yet when this tab
    // bar connects - retry briefly instead of silently no-oping.
    _syncContainerVisibility() {
        const registry = window.__agentforceChatInlineContainer;
        if (!registry) {
            if (this._syncRetries < 20) {
                this._syncRetries += 1;
                // eslint-disable-next-line @lwc/lwc/no-async-operation
                setTimeout(() => this._syncContainerVisibility(), 150);
            }
            return;
        }
        if (this._activeTab === 'ai') {
            registry.showContainer?.();
        } else {
            registry.hideContainer?.();
        }
    }

    get isAiTabActive() {
        return this._activeTab === 'ai';
    }

    get aiTabClass() {
        return this.isAiTabActive ? 'agentforce-tab is-active' : 'agentforce-tab';
    }

    get searchTabClass() {
        return this.isAiTabActive ? 'agentforce-tab' : 'agentforce-tab is-active';
    }

    get aiTabStyle() {
        return this._tabStyle(this.isAiTabActive);
    }

    get searchTabStyle() {
        return this._tabStyle(!this.isAiTabActive);
    }

    _tabStyle(isActive) {
        const activeColor = this._themeColor || this.buttonColor;
        const color = isActive ? activeColor : this.inactiveColor;
        const borderColor = isActive ? activeColor : '#dddbda';
        return `--tab-text-color: ${color}; --tab-border-color: ${borderColor}; --tab-hover-color: ${activeColor};`;
    }

    handleAiClick() {
        if (this._activeTab === 'ai') {
            return;
        }
        this._activeTab = 'ai';

        // A prior version of this handler set the
        // 'agentforce_conversation_ended' sessionStorage flag here (to force
        // a fresh conversation when "New Chat Per Search" is on) and called
        // registry.reset(). That triggered agentforceChat.js's reset+re-init
        // path in a way that produced duplicate/looping sendTextMessage
        // calls and a much slower chat open - reverted. See
        // project_agentforce_tab_button_architecture memory: this needs a
        // different, safer implementation before trying again.
        window.__agentforceChatInlineContainer?.showContainer?.();
        this._syncSearchResultsVisibility();

        // Permission-set-toggle feature disabled.
        // revokeSearchResultsPermission().catch((error) => {
        //     console.error('[AgentforceStartChatButton] Failed to revoke SearchResults permission set', error);
        // });
    }

    handleSearchClick() {
        if (this._activeTab === 'search') {
            return;
        }
        this._activeTab = 'search';
        window.__agentforceChatInlineContainer?.hideContainer?.();
        this._syncSearchResultsVisibility();

        // Permission-set-toggle feature disabled.
        // grantSearchResultsPermission().catch((error) => {
        //     console.error('[AgentforceStartChatButton] Failed to grant SearchResults permission set', error);
        // });
    }
}

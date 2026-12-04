import { LightningElement, api, track, wire } from 'lwc';
import getScreenFlows from '@salesforce/apex/AgentforceFlowController.getScreenFlows';

/**
 * Custom Property Editor for Agentforce Flow Container
 * Configures which Screen Flow to render and completion behavior
 */
export default class AgentforceFlowContainerCPE extends LightningElement {
    // Experience Cloud CPE Contract - Required @api properties
    @api label;
    @api description;
    @api required;
    @api errors;
    @api schema;

    // Internal tracked state for all configuration properties
    @track _config = {};

    // Timestamp of last dispatch to prevent stale overwrites
    _lastDispatchTime = 0;

    // Flow options from Apex
    @track flowOptions = [];
    @track filteredFlowOptions = [];
    @track isLoadingFlows = true;
    @track flowLoadError = null;
    @track searchTerm = '';
    @track isDropdownOpen = false;

    // Default values
    static DEFAULTS = {
        flowApiName: '',
        inputVariableName: 'conversationId',
        sendCompletionMessage: false,
        completionMessage: 'Flow completed'
    };

    // Wire adapter to get Screen Flows
    @wire(getScreenFlows)
    wiredFlows({ error, data }) {
        this.isLoadingFlows = false;
        if (data) {
            this.flowOptions = data.map(flow => ({
                label: flow.label,
                value: flow.apiName,
                description: flow.description
            }));
            this.filteredFlowOptions = [...this.flowOptions];
            this.flowLoadError = null;
        } else if (error) {
            this.flowLoadError = error.body?.message || 'Error loading flows';
            this.flowOptions = [];
            this.filteredFlowOptions = [];
        }
    }

    // Experience Cloud CPE Contract - value getter/setter
    @api
    get value() {
        return JSON.stringify(this._config);
    }

    set value(val) {
        // Skip if we dispatched very recently (within 150ms)
        if (Date.now() - this._lastDispatchTime < 150) {
            return;
        }

        let parsed = {};
        if (typeof val === 'string' && val) {
            try {
                parsed = JSON.parse(val);
            } catch (e) {
                parsed = {};
            }
        } else if (val && typeof val === 'object') {
            parsed = val;
        }

        // Filter out empty string values
        const filtered = Object.fromEntries(
            Object.entries(parsed).filter(([, v]) => v !== '')
        );

        // Merge with defaults
        this._config = { ...AgentforceFlowContainerCPE.DEFAULTS, ...filtered };
    }

    // ==================== COMPUTED PROPERTIES ====================

    get flowApiName() {
        return this._config.flowApiName;
    }

    get inputVariableName() {
        return this._config.inputVariableName;
    }

    get sendCompletionMessage() {
        return this._config.sendCompletionMessage;
    }

    get completionMessage() {
        return this._config.completionMessage;
    }

    get selectedFlowLabel() {
        if (!this._config.flowApiName) {
            return 'Select a Screen Flow...';
        }
        const flow = this.flowOptions.find(f => f.value === this._config.flowApiName);
        return flow ? flow.label : this._config.flowApiName;
    }

    get showCompletionMessageInput() {
        return this._config.sendCompletionMessage;
    }

    get dropdownClass() {
        return this.isDropdownOpen ? 'slds-dropdown-trigger slds-dropdown-trigger_click slds-is-open' : 'slds-dropdown-trigger slds-dropdown-trigger_click';
    }

    get hasFlowOptions() {
        return this.filteredFlowOptions.length > 0;
    }

    // ==================== CORE METHODS ====================

    updateProperty(propertyName, propertyValue) {
        this._config = { ...this._config, [propertyName]: propertyValue };
        this.dispatchValueChange();
    }

    dispatchValueChange() {
        this._lastDispatchTime = Date.now();
        const jsonValue = JSON.stringify(this._config);
        this.dispatchEvent(new CustomEvent('valuechange', {
            detail: { value: jsonValue },
            bubbles: true,
            composed: true
        }));
    }

    // ==================== FLOW SELECTION HANDLERS ====================

    handleSearchInput(event) {
        this.searchTerm = event.target.value.toLowerCase();
        this.filterFlows();
    }

    filterFlows() {
        if (!this.searchTerm) {
            this.filteredFlowOptions = [...this.flowOptions];
        } else {
            this.filteredFlowOptions = this.flowOptions.filter(flow =>
                flow.label.toLowerCase().includes(this.searchTerm) ||
                flow.value.toLowerCase().includes(this.searchTerm) ||
                (flow.description && flow.description.toLowerCase().includes(this.searchTerm))
            );
        }
    }

    handleDropdownToggle() {
        this.isDropdownOpen = !this.isDropdownOpen;
        if (this.isDropdownOpen) {
            // Reset search when opening
            this.searchTerm = '';
            this.filteredFlowOptions = [...this.flowOptions];
        }
    }

    handleFlowSelect(event) {
        const selectedApiName = event.currentTarget.dataset.value;
        this.updateProperty('flowApiName', selectedApiName);
        this.isDropdownOpen = false;
    }

    handleDropdownBlur(event) {
        // Close dropdown when clicking outside
        // Use setTimeout to allow click events on options to fire first
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => {
            this.isDropdownOpen = false;
        }, 200);
    }

    // ==================== OTHER HANDLERS ====================

    handleInputVariableNameChange(event) {
        this.updateProperty('inputVariableName', event.detail.value);
    }

    handleSendCompletionMessageChange(event) {
        this.updateProperty('sendCompletionMessage', event.target.checked);
    }

    handleCompletionMessageChange(event) {
        this.updateProperty('completionMessage', event.detail.value);
    }
}

import { LightningElement, wire } from 'lwc';
import { subscribe, unsubscribe, MessageContext } from 'lightning/messageService';
import USER_CONTEXT_CHANNEL from '@salesforce/messageChannel/UserContextChannel__c';

const READY_EVENT = 'onEmbeddedMessagingReady';

export default class EsdEmbeddedMessagingPrechat extends LightningElement {
    @wire(MessageContext)
    messageContext;

    subscription;
    userContext;
    isEmbeddedMessagingReady = false;

    connectedCallback() {
        this._connectedAt = performance.now();
        // eslint-disable-next-line no-console
        console.log('[ESD DEBUG] esdEmbeddedMessagingPrechat connected, subscribing to UserContextChannel');
        this.subscription = subscribe(this.messageContext, USER_CONTEXT_CHANNEL, (payload) => {
            // eslint-disable-next-line no-console
            console.log('[ESD Timing] UserContextChannel received', (performance.now() - this._connectedAt).toFixed(0), 'ms after connect');
            // eslint-disable-next-line no-console
            console.log('[ESD DEBUG] received UserContextChannel payload', JSON.stringify(payload));
            this.userContext = payload;
            this.trySetHiddenPrechatFields();
        });
        window.addEventListener(READY_EVENT, this.handleEmbeddedMessagingReady);
    }

    disconnectedCallback() {
        unsubscribe(this.subscription);
        window.removeEventListener(READY_EVENT, this.handleEmbeddedMessagingReady);
    }

    handleEmbeddedMessagingReady = () => {
        // eslint-disable-next-line no-console
        console.log('[ESD Timing] onEmbeddedMessagingReady received', (performance.now() - this._connectedAt).toFixed(0), 'ms after connect');
        // eslint-disable-next-line no-console
        console.log('[ESD DEBUG] onEmbeddedMessagingReady fired');
        this.isEmbeddedMessagingReady = true;
        this.trySetHiddenPrechatFields();
    };

    // onEmbeddedMessagingReady fires once per page load. If the SDK was already
    // initialized before this component connected (another initializer got there
    // first, or the chat came up on an earlier page in this SPA session), we never
    // hear it and would wait forever. An iframe inside #embedded-messaging means
    // init has already run; setting the fields now is harmless if it was a bit
    // early, since the ready handler re-applies them if the event does still come.
    isSdkAlreadyInitialized() {
        return typeof window.embeddedservice_bootstrap?.prechatAPI?.setHiddenPrechatFields === 'function'
            && !!document.querySelector('#embedded-messaging iframe');
    }

    trySetHiddenPrechatFields() {
        if (this.userContext && !this.isEmbeddedMessagingReady && this.isSdkAlreadyInitialized()) {
            // eslint-disable-next-line no-console
            console.log('[ESD DEBUG] onEmbeddedMessagingReady already fired before this component connected - SDK is initialized, setting fields now');
            this.isEmbeddedMessagingReady = true;
        }

        if (!this.isEmbeddedMessagingReady || !this.userContext) {
            // eslint-disable-next-line no-console
            console.log('[ESD DEBUG] not ready yet - isEmbeddedMessagingReady:', this.isEmbeddedMessagingReady, 'userContext:', JSON.stringify(this.userContext));
            // Whichever condition is still missing here is the one blocking the
            // hidden fields from being set - compare against the Apex timing log
            // ('[ESD Timing] getUserContext Apex call') to see if the Apex round
            // trip is the actual bottleneck or if it's just waiting on the SDK.
            return;
        }

        // eslint-disable-next-line no-console
        console.log('[ESD Timing] setHiddenPrechatFields firing', (performance.now() - this._connectedAt).toFixed(0), 'ms after connect');

        const { userId, contactId, communityMemberType } = this.userContext;
        const hiddenFields = {
            UserId: userId,
            ContactId: contactId,
            Community_Member_Type_c: communityMemberType
        };

        // eslint-disable-next-line no-console
        console.log('[ESD DEBUG] calling setHiddenPrechatFields with', JSON.stringify(hiddenFields));
        try {
            window.embeddedservice_bootstrap.prechatAPI.setHiddenPrechatFields(hiddenFields);
        } catch (error) {
            // eslint-disable-next-line no-console
            console.error('[ESD DEBUG] setHiddenPrechatFields failed', error);
        }
    }
}
/**
 * @description Controller for AgentforceFlowContainer LWC
 * Provides methods to query available Screen Flows for CPE selection
 */
public with sharing class AgentforceFlowController {

    /**
     * @description Get all active Screen Flows available in the org
     * @return List of FlowOption wrapper objects
     */
    @AuraEnabled(cacheable=true)
    public static List<FlowOption> getScreenFlows() {
        List<FlowOption> options = new List<FlowOption>();

        try {
            // Query active Screen Flows (ProcessType = 'Flow' for Screen Flows)
            List<FlowDefinitionView> flows = [
                SELECT ApiName, Label, Description, ProcessType
                FROM FlowDefinitionView
                WHERE ProcessType = 'Flow'
                AND IsActive = true
                ORDER BY Label ASC
                LIMIT 200
            ];

            for (FlowDefinitionView flow : flows) {
                options.add(new FlowOption(
                    flow.ApiName,
                    flow.Label,
                    flow.Description
                ));
            }
        } catch (Exception e) {
            throw new AuraHandledException('Error retrieving flows: ' + e.getMessage());
        }

        return options;
    }

    /**
     * @description Get MessagingSession ID from a conversation identifier (UUID)
     * @param conversationIdentifier The UUID from Embedded Service events
     * @return The Salesforce MessagingSession ID (0Mw...)
     */
    @AuraEnabled
    public static String getMessagingSessionId(String conversationIdentifier) {
        if (String.isBlank(conversationIdentifier)) {
            return null;
        }

        try {
            // Query MessagingSession using the Conversation.ConversationIdentifier
            List<MessagingSession> sessions = [
                SELECT Id
                FROM MessagingSession
                WHERE Conversation.ConversationIdentifier = :conversationIdentifier
                ORDER BY CreatedDate DESC
                LIMIT 1
            ];

            if (!sessions.isEmpty()) {
                return sessions[0].Id;
            }

            // Fallback: Try direct match on Id if it looks like a Salesforce ID
            if (conversationIdentifier.startsWith('0Mw')) {
                return conversationIdentifier;
            }

            return null;
        } catch (Exception e) {
            System.debug('Error looking up MessagingSession: ' + e.getMessage());
            return null;
        }
    }

    /**
     * @description Wrapper class for Flow options
     */
    public class FlowOption {
        @AuraEnabled public String apiName { get; set; }
        @AuraEnabled public String label { get; set; }
        @AuraEnabled public String description { get; set; }

        public FlowOption(String apiName, String label, String description) {
            this.apiName = apiName;
            this.label = label;
            this.description = description != null ? description : '';
        }
    }
}

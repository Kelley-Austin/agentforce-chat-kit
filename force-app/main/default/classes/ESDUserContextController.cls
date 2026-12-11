public without sharing class ESDUserContextController {
    @AuraEnabled(cacheable=true)
    public static UserContext getUserContext() {
        UserContext context = new UserContext();
        context.userId = UserInfo.getUserId();

        if (UserInfo.getUserType() == 'Guest') {
            return context;
        }

        // Runs in system mode: community profiles don't all grant FLS on Community_Member_Type__c,
        // and WITH USER_MODE would mask it as a nonexistent column. Safe here since the query is
        // hard-scoped to the running user's own Id, not client-supplied.
        List<User> users = [
            SELECT ContactId, Contact.Name, Contact.Community_Member_Type__c
            FROM User
            WHERE Id = :context.userId
        ];

        if (!users.isEmpty() && users[0].Contact != null) {
            context.contactId = users[0].ContactId;
            context.contactName = users[0].Contact.Name;
            context.communityMemberType = users[0].Contact.Community_Member_Type__c;
        }

        return context;
    }

    // sessionId is actually the Conversation Id (matched in the flow against
    // MessagingSession.ConversationId) - the client only has a reliable way to
    // read conversationId (via onEmbeddedMessagingConversationOpened), not the
    // MessagingSession's own Id, from the embedded messaging SDK's events.
    @AuraEnabled
    public static void updateMessagingSession(String sessionId, String userId, String contactId, String communityMemberType, String contactName) {
        // Direct Apex SOQL/DML against MessagingSession and MessagingEndUser is blocked by the
        // platform for this user; Flow's Get/Update Records elements are allowed, so this whole
        // operation (including finding the related MessagingEndUser) runs inside the flow.
        Map<String, Object> inputs = new Map<String, Object>{
            'SessionId' => sessionId,
            'UserId' => userId,
            'ContactId' => contactId,
            'ContactName' => contactName,
            'CommunityMemberType' => communityMemberType
        };
        Flow.Interview.createInterview('Update_Messaging_Session_User_Context', inputs).start();
    }

    public class UserContext {
        @AuraEnabled
        public String userId;
        @AuraEnabled
        public String contactId;
        @AuraEnabled
        public String contactName;
        @AuraEnabled
        public String communityMemberType;
    }
}
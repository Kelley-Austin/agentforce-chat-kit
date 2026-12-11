/**
 * Portable tests for ESDUserContextController.
 *
 * The community-user and guest-user tests adapt to the target org: they look up an
 * Experience Cloud profile / active guest user at runtime and return early (with a
 * debug message) when the org has none, so the class deploys to any org.
 *
 * Prerequisites (see README): Contact.Community_Member_Type__c and the
 * Update_Messaging_Session_User_Context autolaunched flow must exist in the target org.
 */
@isTest
private class ESDUserContextControllerTest {

    private static final String COMMUNITY_EMAIL = 'esdcontexttest@example.com.invalid';

    @isTest
    static void returnsRunningUserId() {
        Test.startTest();
        ESDUserContextController.UserContext context = ESDUserContextController.getUserContext();
        Test.stopTest();

        Assert.areEqual(UserInfo.getUserId(), context.userId, 'Should return the running user Id');
    }

    @isTest
    static void internalUserHasNoContactContext() {
        Test.startTest();
        ESDUserContextController.UserContext context = ESDUserContextController.getUserContext();
        Test.stopTest();

        Assert.isNull(context.contactId, 'Internal users have no Contact');
        Assert.isNull(context.contactName, 'Internal users have no Contact name');
        Assert.isNull(context.communityMemberType, 'Internal users have no member type');
    }

    @isTest
    static void communityUserGetsContactContext() {
        List<Profile> communityProfiles = [
            SELECT Id
            FROM Profile
            WHERE UserType IN ('PowerCustomerSuccess', 'CustomerSuccess', 'CspLitePortal')
            LIMIT 1
        ];
        List<UserRole> roles = [SELECT Id FROM UserRole WHERE PortalType = 'None' LIMIT 1];
        if (communityProfiles.isEmpty() || roles.isEmpty()) {
            System.debug(LoggingLevel.WARN, 'No Experience Cloud profile or internal role in this org - skipping.');
            return;
        }

        // Portal accounts must be owned by a user who has a role.
        User owner = new User(
            Alias = 'esdown',
            Email = 'esdowner@example.com.invalid',
            EmailEncodingKey = 'UTF-8',
            LastName = 'Owner',
            LanguageLocaleKey = 'en_US',
            LocaleSidKey = 'en_US',
            ProfileId = UserInfo.getProfileId(),
            UserRoleId = roles[0].Id,
            TimeZoneSidKey = 'America/Los_Angeles',
            Username = 'esdowner' + DateTime.now().getTime() + '@example.com.invalid'
        );
        insert owner;

        User communityUser;
        System.runAs(owner) {
            Account acc = new Account(Name = 'ESD Context Test Account', OwnerId = owner.Id);
            insert acc;
            Contact con = new Contact(LastName = 'ESDContext', Email = COMMUNITY_EMAIL, AccountId = acc.Id);
            insert con;

            communityUser = new User(
                Alias = 'esdctx',
                Email = COMMUNITY_EMAIL,
                EmailEncodingKey = 'UTF-8',
                FirstName = 'ESD',
                LastName = 'Context',
                LanguageLocaleKey = 'en_US',
                LocaleSidKey = 'en_US',
                ProfileId = communityProfiles[0].Id,
                TimeZoneSidKey = 'America/Los_Angeles',
                Username = 'esdcontexttest' + DateTime.now().getTime() + '@example.com.invalid',
                ContactId = con.Id
            );
            insert communityUser;
        }
        communityUser = [SELECT Id, ContactId, Contact.Name FROM User WHERE Id = :communityUser.Id];

        ESDUserContextController.UserContext context;
        System.runAs(communityUser) {
            Test.startTest();
            context = ESDUserContextController.getUserContext();
            Test.stopTest();
        }

        Assert.areEqual(communityUser.Id, context.userId, 'Should return the community user Id');
        Assert.areEqual(communityUser.ContactId, context.contactId, 'Should return the community user\'s Contact Id');
        Assert.areEqual(communityUser.Contact.Name, context.contactName, 'Should return the Contact name');
    }

    @isTest
    static void guestUserGetsOnlyUserId() {
        List<User> guests = [SELECT Id FROM User WHERE UserType = 'Guest' AND IsActive = true LIMIT 1];
        if (guests.isEmpty()) {
            System.debug(LoggingLevel.WARN, 'No active site guest user in this org - skipping.');
            return;
        }

        ESDUserContextController.UserContext context;
        System.runAs(guests[0]) {
            Test.startTest();
            context = ESDUserContextController.getUserContext();
            Test.stopTest();
        }

        Assert.areEqual(guests[0].Id, context.userId, 'Should return the guest user Id');
        Assert.isNull(context.contactId, 'Guests have no Contact');
        Assert.isNull(context.communityMemberType, 'Guests have no member type');
    }

    @isTest
    static void updateMessagingSessionRunsFlowWithoutError() {
        // No Conversation matches this identifier, so the flow finds nothing to update and must finish cleanly.
        Exception caught;
        Test.startTest();
        try {
            ESDUserContextController.updateMessagingSession(
                'test-conversation-id', UserInfo.getUserId(), null, 'Administrator', 'ESD Context'
            );
        } catch (Exception e) {
            caught = e;
        }
        Test.stopTest();

        Assert.isNull(caught, 'Starting the context flow should not throw: ' + (caught == null ? '' : caught.getMessage()));
    }
}

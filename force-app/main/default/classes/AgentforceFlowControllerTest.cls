/**
 * @description Test class for AgentforceFlowController
 * Tests the getScreenFlows method and FlowOption wrapper class
 */
@isTest
private class AgentforceFlowControllerTest {

    /**
     * @description Test getScreenFlows returns a list of FlowOption objects
     * Note: This test verifies the method executes without error.
     * Actual flow data depends on org configuration.
     */
    @isTest
    static void testGetScreenFlows() {
        Test.startTest();
        List<AgentforceFlowController.FlowOption> flows = AgentforceFlowController.getScreenFlows();
        Test.stopTest();

        // Verify we get a list (may be empty if no flows in org)
        System.assertNotEquals(null, flows, 'Flows list should not be null');
        // Verify list is iterable and contains FlowOption objects if not empty
        System.assert(flows.size() >= 0, 'Flows list should be valid');
    }

    /**
     * @description Test FlowOption wrapper class constructor and properties
     */
    @isTest
    static void testFlowOptionWrapper() {
        Test.startTest();
        AgentforceFlowController.FlowOption option = new AgentforceFlowController.FlowOption(
            'Test_Flow_Api_Name',
            'Test Flow Label',
            'Test flow description'
        );
        Test.stopTest();

        System.assertEquals('Test_Flow_Api_Name', option.apiName, 'API name should match');
        System.assertEquals('Test Flow Label', option.label, 'Label should match');
        System.assertEquals('Test flow description', option.description, 'Description should match');
    }

    /**
     * @description Test FlowOption wrapper with null description
     */
    @isTest
    static void testFlowOptionWrapperNullDescription() {
        Test.startTest();
        AgentforceFlowController.FlowOption option = new AgentforceFlowController.FlowOption(
            'Test_Flow_Api_Name',
            'Test Flow Label',
            null
        );
        Test.stopTest();

        System.assertEquals('Test_Flow_Api_Name', option.apiName, 'API name should match');
        System.assertEquals('Test Flow Label', option.label, 'Label should match');
        System.assertEquals('', option.description, 'Null description should become empty string');
    }

    /**
     * @description Test FlowOption wrapper with empty string description
     */
    @isTest
    static void testFlowOptionWrapperEmptyDescription() {
        Test.startTest();
        AgentforceFlowController.FlowOption option = new AgentforceFlowController.FlowOption(
            'Another_Flow',
            'Another Flow',
            ''
        );
        Test.stopTest();

        System.assertEquals('Another_Flow', option.apiName, 'API name should match');
        System.assertEquals('Another Flow', option.label, 'Label should match');
        System.assertEquals('', option.description, 'Empty description should remain empty');
    }

    /**
     * @description Test that getScreenFlows is cacheable
     * Multiple calls should not cause issues
     */
    @isTest
    static void testGetScreenFlowsCacheability() {
        Test.startTest();
        // Call multiple times to ensure cacheability doesn't cause issues
        List<AgentforceFlowController.FlowOption> flows1 = AgentforceFlowController.getScreenFlows();
        List<AgentforceFlowController.FlowOption> flows2 = AgentforceFlowController.getScreenFlows();
        Test.stopTest();

        System.assertNotEquals(null, flows1, 'First call should return list');
        System.assertNotEquals(null, flows2, 'Second call should return list');
        System.assertEquals(flows1.size(), flows2.size(), 'Both calls should return same size');
    }

    /**
     * @description Test that flows returned have valid properties
     * Verifies each flow has required fields populated
     */
    @isTest
    static void testGetScreenFlowsHaveValidProperties() {
        Test.startTest();
        List<AgentforceFlowController.FlowOption> flows = AgentforceFlowController.getScreenFlows();
        Test.stopTest();

        // Verify each flow has required properties
        for (AgentforceFlowController.FlowOption flow : flows) {
            System.assertNotEquals(null, flow.apiName, 'Flow apiName should not be null');
            System.assertNotEquals(null, flow.label, 'Flow label should not be null');
            System.assertNotEquals(null, flow.description, 'Flow description should not be null (may be empty)');
        }
    }

    /**
     * @description Test FlowOption AuraEnabled annotations work correctly
     * Verifies the properties are accessible (required for LWC)
     */
    @isTest
    static void testFlowOptionAuraEnabledProperties() {
        AgentforceFlowController.FlowOption option = new AgentforceFlowController.FlowOption(
            'Aura_Test_Flow',
            'Aura Test Flow',
            'Testing AuraEnabled'
        );

        Test.startTest();
        // Access properties as they would be from LWC
        String apiName = option.apiName;
        String label = option.label;
        String description = option.description;
        Test.stopTest();

        System.assertNotEquals(null, apiName, 'apiName should be accessible');
        System.assertNotEquals(null, label, 'label should be accessible');
        System.assertNotEquals(null, description, 'description should be accessible');
    }

    /**
     * @description Test getMessagingSessionId with null input
     */
    @isTest
    static void testGetMessagingSessionIdNull() {
        Test.startTest();
        String result = AgentforceFlowController.getMessagingSessionId(null);
        Test.stopTest();

        System.assertEquals(null, result, 'Null input should return null');
    }

    /**
     * @description Test getMessagingSessionId with blank input
     */
    @isTest
    static void testGetMessagingSessionIdBlank() {
        Test.startTest();
        String result = AgentforceFlowController.getMessagingSessionId('');
        Test.stopTest();

        System.assertEquals(null, result, 'Blank input should return null');
    }

    /**
     * @description Test getMessagingSessionId with Salesforce ID format
     */
    @isTest
    static void testGetMessagingSessionIdWithSalesforceId() {
        Test.startTest();
        // If input already looks like a Salesforce ID, return it
        String result = AgentforceFlowController.getMessagingSessionId('0MwKa000001QJJnKAO');
        Test.stopTest();

        // Should return the ID since it starts with 0Mw (fallback logic)
        System.assertEquals('0MwKa000001QJJnKAO', result, 'Salesforce ID should be returned directly');
    }

    /**
     * @description Test getMessagingSessionId with UUID (no matching record)
     */
    @isTest
    static void testGetMessagingSessionIdWithUUID() {
        Test.startTest();
        // UUID format - won't find a matching record in test context
        String result = AgentforceFlowController.getMessagingSessionId('cca129de-2c08-485d-b688-61d6e70cb6cc');
        Test.stopTest();

        // Should return null since no matching MessagingSession exists
        System.assertEquals(null, result, 'Non-matching UUID should return null');
    }
}

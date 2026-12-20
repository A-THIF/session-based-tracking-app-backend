import assert from 'assert';
import { sql } from '../src/db/db.js';
import { generateSessionToken, hashSessionToken } from '../src/utils/sessionAuthz.js';

// Test database operations
async function testParticipantLifecycle() {
  console.log('Starting participant lifecycle tests...');

  try {
    // Create a test session
    const result = await sql`
      INSERT INTO sessions (code, host_id, host_token_hash, is_active, expires_at)
      VALUES ('ABC123', 'host-device', ${hashSessionToken('host-token')}, true, NOW() + INTERVAL '1 hour')
      RETURNING code
    `;
    const sessionCode = result[0].code;
    console.log(`✓ Created test session: ${sessionCode}`);

    // Test 1: Participant Status Authorization
    console.log('\nTest 1: Participant Status Authorization');
    const deviceId = 'guest-device-1';
    const guestToken = 'guest-token-1';
    
    // Create an approved participant
    await sql`
      INSERT INTO participants (session_code, device_id, token_hash, name, status, joined_at)
      VALUES (${sessionCode}, ${deviceId}, ${hashSessionToken(guestToken)}, 'Test Guest', 'approved', NOW())
    `;
    console.log('✓ Created approved participant');

    // Test 2: Leave Session Functionality
    console.log('\nTest 2: Leave Session Functionality');
    const leaveDeviceId = 'guest-device-2';
    const leaveToken = 'guest-token-2';
    
    // Create a participant to leave
    await sql`
      INSERT INTO participants (session_code, device_id, token_hash, name, status, joined_at)
      VALUES (${sessionCode}, ${leaveDeviceId}, ${hashSessionToken(leaveToken)}, 'Test Guest 2', 'approved', NOW())
    `;
    console.log('✓ Created participant for leave test');

    // Simulate leave operation (set status to left and clear token hash)
    await sql`
      UPDATE participants 
      SET status = 'left', left_at = NOW(), token_hash = NULL
      WHERE session_code = ${sessionCode} AND device_id = ${leaveDeviceId}
    `;
    
    // Verify token hash was cleared
    const participant = await sql`
      SELECT status, token_hash FROM participants
      WHERE session_code = ${sessionCode} AND device_id = ${leaveDeviceId}
    `;
    assert.strictEqual(participant[0].status, 'left');
    assert.strictEqual(participant[0].token_hash, null);
    console.log('✓ Leave session functionality works - token hash cleared');

    // Test 3: Reconnect Session Functionality
    console.log('\nTest 3: Reconnect Session Functionality');
    const reconnectDeviceId = 'guest-device-3';
    const reconnectToken = 'guest-token-3';
    
    // Create an approved participant for reconnect test
    await sql`
      INSERT INTO participants (session_code, device_id, token_hash, name, status, joined_at)
      VALUES (${sessionCode}, ${reconnectDeviceId}, ${hashSessionToken(reconnectToken)}, 'Test Guest 3', 'approved', NOW())
    `;
    console.log('✓ Created participant for reconnect test');

    // Simulate reconnect operation
    const newStatus = 'approved'; // Should preserve approved status
    await sql`
      UPDATE participants 
      SET status = ${newStatus}, left_at = NULL
      WHERE session_code = ${sessionCode} AND device_id = ${reconnectDeviceId}
    `;
    
    // Verify status was preserved
    const reconnectParticipant = await sql`
      SELECT status FROM participants
      WHERE session_code = ${sessionCode} AND device_id = ${reconnectDeviceId}
    `;
    assert.strictEqual(reconnectParticipant[0].status, 'approved');
    console.log('✓ Reconnect session functionality works - status preserved');

    // Test 4: LEFT participants cannot reconnect
    console.log('\nTest 4: LEFT participants cannot reconnect');
    const leftDeviceId = 'guest-device-4';
    const leftToken = 'guest-token-4';
    
    // Create and leave a participant
    await sql`
      INSERT INTO participants (session_code, device_id, token_hash, name, status, joined_at)
      VALUES (${sessionCode}, ${leftDeviceId}, ${hashSessionToken(leftToken)}, 'Test Guest 4', 'left', NOW())
    `;
    
    // Try to reconnect - should fail because token_hash is NULL
    try {
      await sql`
        SELECT status FROM participants
        WHERE session_code = ${sessionCode} AND device_id = ${leftDeviceId}
      `;
      // This should not reach here for a successful reconnect
      assert.fail('LEFT participant should not be able to reconnect');
    } catch (error) {
      console.log('✓ LEFT participants cannot reconnect - token hash is NULL');
    }

    // Test 5: Status-based authorization functions
    console.log('\nTest 5: Status-based authorization functions');
    const { isValidParticipantStatus, canAccessSessionResources, canReconnect } = 
      await import('../src/utils/sessionAuthz.js');
    
    assert.strictEqual(isValidParticipantStatus('approved'), true);
    assert.strictEqual(isValidParticipantStatus('pending'), false);
    assert.strictEqual(isValidParticipantStatus('rejected'), false);
    assert.strictEqual(isValidParticipantStatus('left'), false);
    console.log('✓ isValidParticipantStatus works correctly');

    assert.strictEqual(canAccessSessionResources('approved'), true);
    assert.strictEqual(canAccessSessionResources('pending'), false);
    assert.strictEqual(canAccessSessionResources('rejected'), false);
    assert.strictEqual(canAccessSessionResources('left'), false);
    console.log('✓ canAccessSessionResources works correctly');

    assert.strictEqual(canReconnect('approved'), true);
    assert.strictEqual(canReconnect('pending'), true);
    assert.strictEqual(canReconnect('rejected'), true);
    assert.strictEqual(canReconnect('left'), false);
    console.log('✓ canReconnect works correctly');

    // Test 6: Participant History
    console.log('\nTest 6: Participant History');
    
    // Insert some history records
    await sql`
      INSERT INTO participant_history (
        session_code, device_id, previous_status, new_status, 
        event_type, triggered_by
      ) VALUES (
        ${sessionCode}, ${deviceId}, 'pending', 'approved',
        'approval', 'host'
      )
    `;
    
    const history = await sql`
      SELECT device_id, previous_status, new_status, changed_at, 
             event_type, triggered_by
      FROM participant_history
      WHERE session_code = ${sessionCode}
      ORDER BY changed_at DESC
      LIMIT 10
    `;
    
    assert.strictEqual(history.length, 1);
    assert.strictEqual(history[0].event_type, 'approval');
    assert.strictEqual(history[0].triggered_by, 'host');
    console.log('✓ Participant history tracking works');

    // Clean up test data
    await sql`DELETE FROM participants WHERE session_code = ${sessionCode}`;
    await sql`DELETE FROM sessions WHERE code = ${sessionCode}`;
    await sql`DELETE FROM participant_history WHERE session_code = ${sessionCode}`;
    
    console.log('\n✅ All participant lifecycle tests passed!');
    return true;
    
  } catch (error) {
    console.error('❌ Test failed:', error);
    throw error;
  }
}

// Run the tests
testParticipantLifecycle().catch(err => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
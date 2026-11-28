/**
 * Characterization of when a request or command carries a split descriptor
 * intent: its own `splitDescriptorIntent` property says so, whatever the
 * value; a property inherited through the prototype chain does not. The same
 * presence decides what travels onward and whether the strict descriptor
 * identity applies.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  carriesSplitDescriptorIntent,
  onwardSplitDescriptorIntent,
  usesSplitDescriptorIdentity,
} from '../../src/partition/partition-split-descriptor-command.js';

const INTENT = Object.freeze({action: 'insert', tableId: 't', partitionId: 'p1',
  workflowId: 'w', workflowAttempt: 1});

function inheritingIntent() {
  return Object.create({splitDescriptorIntent: INTENT});
}

test('an own splitDescriptorIntent property is carried, whatever its value', () => {
  assert.equal(carriesSplitDescriptorIntent({splitDescriptorIntent: INTENT}), true);
  assert.equal(carriesSplitDescriptorIntent({splitDescriptorIntent: undefined}), true);
  assert.equal(carriesSplitDescriptorIntent({}), false);
});

test('an inherited splitDescriptorIntent property is not carried', () => {
  const inherited = inheritingIntent();
  assert.equal(inherited.splitDescriptorIntent, INTENT, 'the property is readable');
  assert.equal(carriesSplitDescriptorIntent(inherited), false);
});

test('only a carried intent travels onward and selects the descriptor identity', () => {
  assert.deepEqual(onwardSplitDescriptorIntent({splitDescriptorIntent: INTENT}),
    {splitDescriptorIntent: INTENT});
  assert.deepEqual(onwardSplitDescriptorIntent(inheritingIntent()), {});
  assert.equal(usesSplitDescriptorIdentity({splitDescriptorIntent: INTENT}), true);
  assert.equal(usesSplitDescriptorIdentity(inheritingIntent()), false);
});

// Text emitted into projects created with service init --framework hono.
function honoTestSource() {
  return `import assert from 'node:assert/strict';
import test from 'node:test';
import service, {operations} from '../lagrange.service.js';

const batches = [
  [
    {id: 1, account_id: 101, amount_cents: 1500},
    {id: 2, account_id: 202, amount_cents: 4200},
  ],
  [
    {id: 3, account_id: 101, amount_cents: 2000},
    {id: 4, account_id: 101, amount_cents: 500},
  ],
];

function request(body) {
  return new Request('http://localhost/amounts/summary', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body,
  });
}

test('the route returns the total for the requested account', async () => {
  // Supply local batches at the host-call boundary. Both functions belong
  // to the actual service and will be compiled into its component.
  const lagrange = {
    async call(operation, args) {
      assert.equal(operation, operations.summarizeAmounts);
      const partials = [];
      for (const rows of batches) {
        operation.run(rows, args, {emit: (key, value) => partials.push([key, value])});
      }
      return operation.reduce(partials, args);
    },
  };
  const expected = [
    {accountId: 101, totalCents: 4000, transactions: 3, contributingShards: 2},
    {accountId: 202, totalCents: 4200, transactions: 1, contributingShards: 1},
    {accountId: 303, totalCents: 0, transactions: 0, contributingShards: 0},
  ];
  for (const summary of expected) {
    const {accountId} = summary;
    const response = await service.fetch(request(JSON.stringify({accountId})), {lagrange});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), summary);
  }
});

test('invalid input is rejected before a host call', async () => {
  const invalid = [
    ['{', 'invalid_request_body'],
    ['{"accountId":-1}', 'invalid_account_id'],
  ];
  for (const [body, error] of invalid) {
    const response = await service.fetch(request(body));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {error});
  }
});
`;
}

function honoReadme(serviceName, receiptPath) {
  return `# ${serviceName}

Edit [lagrange.service.js](lagrange.service.js) to change the Hono route or
the account summary it returns. A POST to \`/amounts/summary\` validates the
account ID and calls \`summarizeAmounts\`. An omitted or null account ID
selects all accounts. The operation totals matching payments in each
partition and combines the contributions into one response.

From this directory, install the pinned Hono dependency and run the test.

\`\`\`sh
npm install
npm test
\`\`\`

[test/amounts.test.js](test/amounts.test.js) sends Fetch requests through the
authored route. It supplies two local payment batches to the real partition
and reducer functions. The fixtures cover separate accounts, an empty result
and invalid requests. This test runs without a cluster.

Use the Lagrange CLI installed in this npm project or its parent to compile
the service.

\`\`\`sh
npm run build
\`\`\`

The script generates the component entry, runtime types and deployment records,
then builds \`.lagrange/component.wasm\`. It prints the OCI manifest digest.

To publish to a service-capable cluster, configure the CLI's PostgreSQL
connection for that cluster. A successful publication writes
\`${receiptPath}\`. Deploy that receipt using a key you choose
for this revision. Reuse the key if you retry the same deployment.

\`\`\`sh
npm exec --offline -- lagrange service publish .
npm run deploy -- --idempotency-key amounts-install-v1
\`\`\`

To publish a change, edit the route or operation and its expected result.
Increment \`VERSION\` in \`lagrange.service.js\`, for example from \`0.1.0\`
to \`0.1.1\`. Rerun the tests, build, and publish. Deploy the new receipt
with a fresh key.
`;
}

export {honoReadme, honoTestSource};

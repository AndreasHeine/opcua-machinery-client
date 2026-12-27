const assert = require("node:assert/strict");
const { test } = require("node:test");
const { AttributeIds, ReferenceTypeIds, StatusCodes } = require("node-opcua");
const { UaTypeResolver } = require("../dst/src/ua-types");

const good = { value: StatusCodes.Good.value, toString: () => "Good" };

/*
 * Fake session serving a tiny type hierarchy:
 *   ns=5;i=100 -[HasTypeDefinition]-> ns=3;i=1008 -[HasSubtype (inverse walk)]-> ns=3;i=1007 (root)
 * Counts every browse/read so the tests can assert that concurrent callers share in-flight work.
 */
const makeSession = (options = {}) => {
    const counters = { browse: 0, read: 0 };
    let typeDefFailed = false;
    return {
        counters,
        async browse(request) {
            counters.browse += 1;
            if (request.referenceTypeId === ReferenceTypeIds.HasTypeDefinition) {
                if (options.failTypeDefOnce === true && typeDefFailed === false) {
                    typeDefFailed = true;
                    throw new Error("transient failure");
                }
                return { statusCode: good, references: [{ nodeId: { namespace: 3, identifierType: 1, value: 1008 } }] };
            }
            if (request.referenceTypeId === ReferenceTypeIds.HasSubtype && request.nodeId === "ns=3;i=1008") {
                return { statusCode: good, references: [{ nodeId: { namespace: 3, identifierType: 1, value: 1007 } }] };
            }
            return { statusCode: good, references: [] };
        },
        async read(requests) {
            counters.read += 1;
            return requests.map((request) => request.attributeId === AttributeIds.BrowseName
                ? { statusCode: good, value: { value: { name: `Type_${request.nodeId}` } } }
                : { statusCode: good, value: { value: { text: `Type ${request.nodeId}` } } });
        },
    };
};

const namespaceArray = ["", "http://opcfoundation.org/UA/", "http://example.com/", "http://opcfoundation.org/UA/Machinery/"];

test("concurrent chainOf calls share one in-flight walk", async () => {
    const session = makeSession();
    const resolver = new UaTypeResolver(session, namespaceArray);
    const [chainA, chainB] = await Promise.all([
        resolver.chainOf("ns=3;i=1008"),
        resolver.chainOf("ns=3;i=1008"),
    ]);
    assert.deepEqual(chainA, chainB);
    assert.deepEqual(chainA.map((entry) => entry.nodeId), ["ns=3;i=1008", "ns=3;i=1007"]);
    /* One walk = 2 name reads + 2 supertype browses, no matter how many callers asked. */
    assert.equal(session.counters.browse, 2);
    assert.equal(session.counters.read, 2);
});

test("concurrent typeDefinitionOf calls issue one browse", async () => {
    const session = makeSession();
    const resolver = new UaTypeResolver(session, namespaceArray);
    const [a, b] = await Promise.all([
        resolver.typeDefinitionOf("ns=5;i=100"),
        resolver.typeDefinitionOf("ns=5;i=100"),
    ]);
    assert.equal(a, "ns=3;i=1008");
    assert.equal(b, "ns=3;i=1008");
    assert.equal(session.counters.browse, 1);
});

test("a failed lookup is evicted so the next call retries", async () => {
    const session = makeSession({ failTypeDefOnce: true });
    const resolver = new UaTypeResolver(session, namespaceArray);
    await assert.rejects(() => resolver.typeDefinitionOf("ns=5;i=100"), /transient failure/);
    const retry = await resolver.typeDefinitionOf("ns=5;i=100");
    assert.equal(retry, "ns=3;i=1008");
    assert.equal(session.counters.browse, 2);
});

test("resolved lookups stay cached for later callers", async () => {
    const session = makeSession();
    const resolver = new UaTypeResolver(session, namespaceArray);
    await resolver.chainOf("ns=3;i=1008");
    await resolver.chainOf("ns=3;i=1008");
    assert.equal(session.counters.browse, 2);
    assert.equal(session.counters.read, 2);
});
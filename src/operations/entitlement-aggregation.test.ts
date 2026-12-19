import { EntitlementV2025 } from 'sailpoint-api-client'
import { Config, EntitlementDefinition } from '../model/config'
import {
    aggregateEntitlements,
    EntitlementAggregationClient,
    EntitlementEnrichmentError,
} from './entitlement-aggregation'

jest.mock('@sailpoint/connector-sdk', () => ({
    logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const query = 'source.id eq "directory" and attribute eq "memberOf"'
const prod: EntitlementV2025 = {
    id: 'prod-admin',
    name: 'CN=Admin,OU=Prod,OU=Example,DC=example,DC=com',
    value: 'CN=Admin,OU=Prod,OU=Example,DC=example,DC=com',
    attribute: 'memberOf',
}
const dev: EntitlementV2025 = {
    id: 'dev-user',
    name: 'CN=User,OU=Dev,OU=Example,DC=example,DC=com',
    value: 'CN=User,OU=Dev,OU=Example,DC=example,DC=com',
    attribute: 'memberOf',
}
const other: EntitlementV2025 = {
    id: 'other',
    name: 'CN=Other,OU=Elsewhere,DC=example,DC=com',
    value: 'CN=Other,OU=Elsewhere,DC=example,DC=com',
    attribute: 'memberOf',
}

const definition = (application: string, overrides: Partial<EntitlementDefinition> = {}): EntitlementDefinition => ({
    name: `${application} enrichment`,
    query,
    entitlementExpression: "#if($id == 'prod-admin')include#end",
    additionalEntitlementExpressions: ["#if($id == 'dev-user')include#end"],
    requestable: false,
    requireApproval: false,
    businessApplicationName: application,
    displayNameExpression: '$businessApplication - $environment - $technicalName',
    descriptionExpression: '$businessApplication access in $environment',
    businessApplicationMetadataKey: 'businessApplication',
    businessApplicationMetadataValue: 'exampleApp',
    environmentExpression: 'Prod',
    environmentMetadataKey: 'environment',
    ...overrides,
})

const config = (...entitlements: EntitlementDefinition[]): Config =>
    ({
        entitlements,
    } as Config)

const makeClient = (entitlements: EntitlementV2025[] = [prod, dev, other]) => ({
    listEntitlements: jest.fn(async () => entitlements),
    updateEntitlementsInBulk: jest.fn(async () => undefined),
    putEntitlementRequestConfig: jest.fn(async () => ({})),
    patchEntitlement: jest.fn(async (id: string, _patch: unknown) => ({ id })),
    updateEntitlementMetadata: jest.fn(async (_ids: string[], _values: unknown) => undefined),
})

const run = (client: ReturnType<typeof makeClient>, ...definitions: EntitlementDefinition[]) =>
    aggregateEntitlements(config(...definitions), client as unknown as EntitlementAggregationClient)

describe('entitlement application enrichment', () => {
    it('ORs environment expressions, reuses a shared query and honors dry run', async () => {
        const client = makeClient()

        await run(
            client,
            definition('Example', { dryRun: true }),
            definition('Other', {
                entitlementExpression: "#if($id == 'other')include#end",
                additionalEntitlementExpressions: [],
                dryRun: true,
            })
        )

        expect(client.listEntitlements).toHaveBeenCalledTimes(1)
        expect(client.patchEntitlement).not.toHaveBeenCalled()
        expect(client.updateEntitlementMetadata).not.toHaveBeenCalled()
        expect(client.updateEntitlementsInBulk).not.toHaveBeenCalled()
    })

    it('patches friendly context and AMM without changing the technical value', async () => {
        const client = makeClient([
            {
                ...prod,
                accessModelMetadata: {
                    attributes: [{ key: 'risk', values: [{ value: 'high' }] }],
                },
            },
        ])

        await run(client, definition('Example'))

        expect(client.patchEntitlement).toHaveBeenCalledTimes(1)
        const [id, patch] = client.patchEntitlement.mock.calls[0]
        expect(id).toBe('prod-admin')
        expect(patch).toEqual([
            { op: 'replace', path: '/name', value: 'Example - Prod - Admin' },
            {
                op: 'replace',
                path: '/description',
                value: 'Example access in Prod [AMC-ENT:Example]',
            },
        ])
        expect(client.updateEntitlementMetadata).toHaveBeenCalledWith(
            ['prod-admin'],
            [
                { attribute: 'businessApplication', values: ['exampleApp'] },
                { attribute: 'environment', values: ['Prod'] },
            ]
        )
        expect(JSON.stringify(patch)).not.toContain('/value')
    })

    it('does not patch an already-owned entitlement whose enrichment is unchanged', async () => {
        const client = makeClient([
            {
                ...prod,
                name: 'Example - Prod - Admin',
                description: 'Example access in Prod [AMC-ENT:Example]',
                accessModelMetadata: {
                    attributes: [
                        { key: 'businessApplication', values: [{ value: 'exampleApp' }] },
                        { key: 'environment', values: [{ value: 'Prod' }] },
                    ],
                },
            },
        ])

        await run(client, definition('Example'))

        expect(client.patchEntitlement).not.toHaveBeenCalled()
        expect(client.updateEntitlementMetadata).not.toHaveBeenCalled()
    })

    describe('native description toggle', () => {
        const withNative = (entitlement: EntitlementV2025, description: unknown): EntitlementV2025 => ({
            ...entitlement,
            attributes: { description },
        })
        const descriptionPatches = (client: ReturnType<typeof makeClient>) =>
            Object.fromEntries(
                client.patchEntitlement.mock.calls.map(([id, patch]) => [
                    id,
                    (patch as Array<{ path: string; value: string }>).find((op) => op.path === '/description')?.value,
                ])
            )

        it('uses the native description when on and falls back to the generated description when blank', async () => {
            const client = makeClient([withNative(prod, 'Admins for the Example portal'), withNative(dev, '  ')])

            await run(client, definition('Example', { useNativeDescription: true }))

            expect(descriptionPatches(client)).toEqual({
                'prod-admin': 'Admins for the Example portal [AMC-ENT:Example]',
                'dev-user': 'Example access in Prod [AMC-ENT:Example]',
            })
        })

        it('ignores the native description when off', async () => {
            const client = makeClient([withNative(prod, 'Admins for the Example portal')])

            await run(client, definition('Example'))

            expect(descriptionPatches(client)).toEqual({ 'prod-admin': 'Example access in Prod [AMC-ENT:Example]' })
        })

        it('strips ownership markers from the native text and reads multi-valued attributes', async () => {
            const client = makeClient([
                withNative(prod, 'Portal admins [AMC-ENT:Other]'),
                withNative(dev, ['', 'Portal users']),
            ])

            await run(client, definition('Example', { useNativeDescription: true }))

            expect(descriptionPatches(client)).toEqual({
                'prod-admin': 'Portal admins [AMC-ENT:Example]',
                'dev-user': 'Portal users [AMC-ENT:Example]',
            })
        })

        it('does not patch when the native description is already applied', async () => {
            const client = makeClient([
                {
                    ...withNative(prod, 'Admins for the Example portal'),
                    name: 'Example - Prod - Admin',
                    description: 'Admins for the Example portal [AMC-ENT:Example]',
                    accessModelMetadata: {
                        attributes: [
                            { key: 'businessApplication', values: [{ value: 'exampleApp' }] },
                            { key: 'environment', values: [{ value: 'Prod' }] },
                        ],
                    },
                },
            ])

            await run(client, definition('Example', { useNativeDescription: true }))

            expect(client.patchEntitlement).not.toHaveBeenCalled()
            expect(client.updateEntitlementMetadata).not.toHaveBeenCalled()
        })

        it('refuses an entitlement owned by another business application', async () => {
            const client = makeClient([
                {
                    ...withNative(prod, 'Admins for the Example portal'),
                    description: 'Other access in Prod [AMC-ENT:Other]',
                },
            ])

            await expect(run(client, definition('Example', { useNativeDescription: true }))).rejects.toThrow(
                'owned by business application "Other"'
            )
            expect(client.patchEntitlement).not.toHaveBeenCalled()
            expect(client.updateEntitlementMetadata).not.toHaveBeenCalled()
        })

        it('does not overwrite an unowned manually managed description', async () => {
            const client = makeClient([
                {
                    ...withNative(prod, 'Admins for the Example portal'),
                    description: 'Curated description',
                    manuallyUpdatedFields: { DESCRIPTION: true },
                },
            ])

            await expect(run(client, definition('Example', { useNativeDescription: true }))).rejects.toThrow(
                'manually managed description'
            )
            expect(client.patchEntitlement).not.toHaveBeenCalled()
        })
    })

    it('chunks metadata updates at the API limit', async () => {
        const entitlements = Array.from({ length: 51 }, (_, index) => ({
            ...prod,
            id: `group-${index}`,
            value: `CN=Group-${index},OU=Prod,OU=Example,DC=example,DC=com`,
        }))
        const client = makeClient(entitlements)

        await run(
            client,
            definition('Example', {
                entitlementExpression: 'include',
                additionalEntitlementExpressions: [],
            })
        )

        expect(client.updateEntitlementMetadata).toHaveBeenCalledTimes(2)
        expect(client.updateEntitlementMetadata.mock.calls.map(([ids]) => ids.length)).toEqual([50, 1])
    })

    it('fails before writing when one entitlement matches two applications', async () => {
        const client = makeClient([prod])

        await expect(run(client, definition('Example'), definition('Second'))).rejects.toThrow(
            EntitlementEnrichmentError
        )
        expect(client.patchEntitlement).not.toHaveBeenCalled()
        expect(client.updateEntitlementMetadata).not.toHaveBeenCalled()
        expect(client.updateEntitlementsInBulk).not.toHaveBeenCalled()
    })

    it('does not overwrite an unowned manually managed display name', async () => {
        const client = makeClient([
            {
                ...prod,
                name: 'Curated name',
                manuallyUpdatedFields: { DISPLAY_NAME: true },
            },
        ])

        await expect(run(client, definition('Example'))).rejects.toThrow('manually managed display name')
        expect(client.patchEntitlement).not.toHaveBeenCalled()
    })

    it('preserves the existing bulk entitlement update behavior', async () => {
        const client = makeClient([prod])
        const legacy: EntitlementDefinition = {
            name: 'Privileged groups',
            query,
            entitlementExpression: 'include',
            requestable: false,
            requireApproval: false,
            privileged: true,
        }

        await run(client, legacy)

        expect(client.updateEntitlementsInBulk).toHaveBeenCalledWith(
            ['prod-admin'],
            [{ op: 'replace', path: '/privileged', value: true }]
        )
        expect(client.patchEntitlement).not.toHaveBeenCalled()
    })
})

describe('write order', () => {
    it('patches every entitlement of an application before updating its metadata', async () => {
        const client = makeClient()
        const calls: string[] = []
        client.patchEntitlement.mockImplementation(async (id: string) => {
            calls.push(`patch ${id}`)
            return { id }
        })
        client.updateEntitlementMetadata.mockImplementation(async () => {
            calls.push('metadata')
        })

        await run(client, definition('Example App'))

        expect(calls).toEqual(['patch prod-admin', 'patch dev-user', 'metadata'])
    })
})

describe('large sources', () => {
    it('yields to the event loop while selecting entitlements', async () => {
        const filler: EntitlementV2025[] = Array.from({ length: 1200 }, (_, i) => ({
            id: `filler-${i}`,
            name: `CN=Filler${i},OU=Elsewhere,DC=example,DC=com`,
            value: `CN=Filler${i},OU=Elsewhere,DC=example,DC=com`,
            attribute: 'memberOf',
        }))
        const client = makeClient([...filler, prod, dev])
        const events: string[] = []
        client.patchEntitlement.mockImplementation(async (id: string) => {
            events.push('patch')
            return { id }
        })
        setImmediate(() => events.push('other work'))

        await run(client, definition('Example App'))

        expect(events[0]).toBe('other work')
        expect(client.patchEntitlement).toHaveBeenCalledTimes(2)
    })
})

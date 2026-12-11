import velocityjs from 'velocityjs'
import { buildEntitlementVelocityContext, evaluateVelocityExpression } from './velocity'

describe('evaluateVelocityExpression', () => {
    it('renders the same template against different contexts', () => {
        const template = '#if($value.toLowerCase().indexOf(",ou=prod,") >= 0)production#{else}other#end'

        expect(evaluateVelocityExpression(template, { value: 'CN=App-Read,OU=Prod,OU=App,DC=example,DC=com' })).toBe(
            'production'
        )
        expect(evaluateVelocityExpression(template, { value: 'CN=App-Read,OU=Dev,OU=App,DC=example,DC=com' })).toBe(
            'other'
        )
    })

    it('does not leak #set variables between renders', () => {
        const template = '#if($first)#set($seen = "yes")#end$!seen'

        expect(evaluateVelocityExpression(template, { first: true })).toBe('yes')
        expect(evaluateVelocityExpression(template, { first: false })).toBe('')
    })

    it('parses each distinct template only once', () => {
        const parse = jest.spyOn(velocityjs, 'parse')
        const template = '$technicalName parse-once'

        evaluateVelocityExpression(template, { technicalName: 'a' })
        evaluateVelocityExpression(template, { technicalName: 'b' })

        expect(parse.mock.calls.filter(([source]) => source === template)).toHaveLength(1)
        parse.mockRestore()
    })

    it('exposes entitlement fields at the top level and nested', () => {
        const context = buildEntitlementVelocityContext({ name: 'App-Read' }, { environment: 'production' })

        expect(evaluateVelocityExpression('$name $entitlement.name $environment', context)).toBe(
            'App-Read App-Read production'
        )
    })
})

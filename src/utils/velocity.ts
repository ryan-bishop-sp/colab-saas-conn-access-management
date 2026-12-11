import velocityjs from 'velocityjs'

const parsedTemplates = new Map<string, ReturnType<typeof velocityjs.parse>>()

const parseTemplate = (template: string): ReturnType<typeof velocityjs.parse> => {
    let parsed = parsedTemplates.get(template)
    if (!parsed) {
        parsed = velocityjs.parse(template)
        parsedTemplates.set(template, parsed)
    }
    return parsed
}

/**
 * Evaluates a Velocity template string with the given context.
 * Parsed templates are cached, so each distinct template is parsed once per process.
 *
 * @param template - Velocity template string (e.g. "$name - $value")
 * @param context - Key-value context for template variables
 * @returns Rendered string
 * @throws Error if template parsing or rendering fails
 */
export function evaluateVelocityExpression(
    template: string,
    context: Record<string, unknown> = {}
): string {
    const velocity = new velocityjs.Compile(parseTemplate(template))
    return velocity.render(context)
}

/**
 * Builds entitlement template context with both nested and top-level access.
 *
 * This keeps expressions backward-compatible:
 * - Preferred: $entitlement.name
 * - Supported alias: $name
 */
export function buildEntitlementVelocityContext<T extends object>(
    entitlement: T,
    additionalContext: Record<string, unknown> = {}
): Record<string, unknown> {
    return {
        entitlement,
        ...(entitlement as Record<string, unknown>),
        ...additionalContext,
    }
}

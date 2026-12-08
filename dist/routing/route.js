import { DriverError } from "../domain.js";
import { ollamaEndpoint } from "../config/index.js";
import { PRESETS, ROLES, localRoles, modelName, ollamaRoles, uniqueModels, } from "./models.js";
// Upstreams that collect data are never used: this becomes OpenRouter's request-body routing
// preference. Every OpenRouter model carries it.
const OPENROUTER_PRIVATE = { provider: { data_collection: "deny", sort: "throughput" } };
/** A model as the engine's session takes it, with the provider-specific options baked in. */
function model(provider, id) {
    return provider === "openrouter"
        ? { providerID: provider, id, options: OPENROUTER_PRIVATE }
        : { providerID: provider, id };
}
/** The role defaults for a provider, reading the user config for the two config-based endpoints. */
function rolesOf(provider, env) {
    if (provider === "local")
        return localRoles(env);
    if (provider === "ollama")
        return ollamaRoles(env);
    return ROLES[provider];
}
/** The first item of a list the role tables guarantee is non-empty. */
function first(list, what) {
    const value = list[0];
    if (value === undefined)
        throw new DriverError("CONFIG_INVALID", `no ${what} model configured`);
    return value;
}
/**
 * Whether the provider is the config-based local endpoint (the custom endpoint, or Ollama on this
 * machine): it has no presets.
 */
function localEndpoint(provider, env) {
    if (provider === "local")
        return true;
    if (provider !== "ollama")
        return false;
    try {
        return ollamaEndpoint(env)?.endpoint === "local";
    }
    catch {
        return false; // a damaged entry is reported by the config load, not here
    }
}
/** The models config in force: the chosen preset's models, with explicit `models` roles winning. */
export function effectiveModels(provider, config, env = process.env) {
    const preset = localEndpoint(provider, env) || !config.preset
        ? undefined
        : PRESETS[provider][config.preset];
    return { ...preset, ...(config.models ?? {}) };
}
/**
 * The preset whose route `models` gives on this provider, else `custom`. A tie names `balanced`,
 * the default route; a local endpoint is always `custom`.
 */
export function presetOf(provider, models = {}, env = process.env) {
    if (localEndpoint(provider, env))
        return "custom";
    const presets = PRESETS[provider];
    const key = (candidate) => JSON.stringify(fullRoute(provider, candidate, env));
    return ["balanced", "cheapest", "strongest"].find((preset) => key(presets[preset]) === key(models)) ?? "custom";
}
/** Every distinct model a route may send code to, first to last. */
export function routeModels(route) {
    return uniqueModels([
        route.implement,
        route.medium,
        route.hard,
        route.research,
        route.escalation,
        ...route.fallbacks,
        ...route.researchFallbacks,
    ]);
}
/**
 * The model a job implements on: `hard` takes the hard model, else the medium one; `medium` takes
 * the medium one; `easy` or no hint takes `implement`.
 */
export function tierModel(route, difficulty) {
    const tier = difficulty === "hard" ? (route.hard ?? route.medium) : difficulty === "medium" ? route.medium : undefined;
    return tier ?? route.implement;
}
/** The entries of `models` that name another provider than the one logged in. */
export function foreignModels(provider, models = {}) {
    const namesAnotherProvider = (name) => !name.startsWith(`${provider}/`);
    const roles = ["implement", "medium", "hard", "research", "escalation"];
    const foreign = roles.flatMap((role) => {
        const name = models[role];
        return name !== undefined && namesAnotherProvider(name) ? [{ role, name }] : [];
    });
    const fallbacks = (models.fallback ?? [])
        .filter(namesAnotherProvider)
        .map((name) => ({ role: "fallback", name }));
    return [...foreign, ...fallbacks];
}
/**
 * Every model a provider's worker may run: the provider defaults overridden by the config, before
 * the repository's consent filters them. `fallbacks` continue the session when the current model
 * hits a provider limit; they are the config's fallbacks when it sets any, else the role's.
 */
export function fullRoute(provider, models = {}, env = process.env) {
    const roles = rolesOf(provider, env);
    /** The id inside a `provider/model` name, or undefined when the name belongs to another provider. */
    const own = (name) => name?.startsWith(`${provider}/`) ? name.slice(provider.length + 1) : undefined;
    // a full model name's effort (an engine variant), attached wherever a role or fallback uses it
    const withVariant = (ref) => {
        const variant = models.variants?.[modelName(ref)];
        return variant === undefined ? ref : { ...ref, variant };
    };
    const routed = (id) => withVariant(model(provider, id));
    const tier = (name) => {
        const id = own(name);
        return id === undefined ? undefined : routed(id);
    };
    const ownFallbacks = models.fallback
        ?.map(own)
        .filter((id) => id !== undefined);
    const research = own(models.research) ?? first(roles.research, "research");
    return {
        implement: routed(own(models.implement) ?? first(roles.implement, "implement")),
        medium: tier(models.medium),
        hard: tier(models.hard),
        fallbacks: (models.fallback ? (ownFallbacks ?? []) : roles.implement.slice(1)).map(routed),
        escalation: tier(models.escalation) ?? (roles.escalation === undefined ? undefined : routed(roles.escalation)),
        research: routed(research),
        researchFallbacks: roles.research.slice(1).map(routed),
    };
}
//# sourceMappingURL=route.js.map
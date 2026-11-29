declare const __SPANA_GIT_SHA__: string | null | undefined;

/** Commit the published package was built from (`undefined` when running from source). */
export const buildInfo: { readonly gitSha: string | undefined } = {
  gitSha: typeof __SPANA_GIT_SHA__ === "string" ? __SPANA_GIT_SHA__ : undefined,
};

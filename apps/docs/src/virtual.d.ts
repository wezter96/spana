// Starlight ships source files that import these virtual modules but does not export their types.
declare module "virtual:starlight/user-config" {
  const config: import("@astrojs/starlight/types").StarlightConfig;
  export default config;
}
declare module "virtual:astro-expressive-code/*";

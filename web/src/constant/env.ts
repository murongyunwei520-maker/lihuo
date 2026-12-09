export const APP_VERSION = __APP_VERSION__ || "dev";

export const DOCS_URL = import.meta.env.VITE_DOC_URL || "https://docs.canvas.best";

export const PACKAGED_PLUGIN_DIRECTORY = `${import.meta.env.BASE_URL}official-plugins/`;
export const PLUGIN_REGISTRY_URL = import.meta.env.VITE_PLUGIN_REGISTRY_URL || PACKAGED_PLUGIN_DIRECTORY + "official-plugins.json";

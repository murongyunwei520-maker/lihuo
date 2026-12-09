const { join } = require("node:path");
exports.default = async ({ appOutDir }) => {
    const { verifyResources } = await import("./resource-integrity.mjs");
    await verifyResources(join(appOutDir, "resources"), require("./desktop-policy.json").files);
};

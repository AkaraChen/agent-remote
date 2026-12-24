declare module "*.sql" {
  const sql: string;
  export default sql;
}

declare module "*.so" {
  const assetPath: string;
  export default assetPath;
}

declare module "*.dylib" {
  const assetPath: string;
  export default assetPath;
}

declare module "*.dll" {
  const assetPath: string;
  export default assetPath;
}

declare module "*.exe" {
  const assetPath: string;
  export default assetPath;
}

declare module "*.node" {
  const assetPath: string;
  export default assetPath;
}

declare module "../../node_modules/@microsoft/mxc-sdk/bin/x64/lxc-exec" {
  const assetPath: string;
  export default assetPath;
}

declare module "../../node_modules/@microsoft/mxc-sdk/bin/arm64/lxc-exec" {
  const assetPath: string;
  export default assetPath;
}

declare module "../../node_modules/@microsoft/mxc-sdk/bin/arm64/mxc-exec-mac" {
  const assetPath: string;
  export default assetPath;
}

declare module "mcp-remote/dist/proxy.js" {
  export {};
}

declare module "../../web/dist/*" {
  const assetPath: string;
  export default assetPath;
}

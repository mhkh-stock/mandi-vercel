// Nested route shim: Vercel catch-all api/[...path].mjs only matched one
// segment live, so deeper /api/* paths 404'd at the platform. Re-export.
export { default } from '../../[...path].mjs';

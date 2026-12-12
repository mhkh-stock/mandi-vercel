// Nested route shim: Vercel catch-all api/[...path].mjs only matched one
// segment live, so /api/register/* 404'd at the platform. Re-export the handler.
export { default } from '../[...path].mjs';

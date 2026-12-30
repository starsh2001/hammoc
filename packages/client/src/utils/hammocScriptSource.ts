// ISSUE-193: the generated-script embedding rule lives in @hammoc/shared (the G2 accessory module
// builds the same loop sources on the server); this module keeps the client import path.
export { buildPromptLoopSource, escapeScriptTemplateText, scriptTemplateLiteral } from '@hammoc/shared';

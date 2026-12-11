/**
 * Prompt chain limits (Epic 24).
 *
 * CHAIN_MAX_ITEMS is the DEFAULT chain item cap. The effective cap is a user
 * preference (`chainMaxItems`, resolved through `resolveChainMaxItems` which
 * clamps to [CHAIN_MAX_ITEMS_MIN, CHAIN_MAX_ITEMS_MAX]) — server enforcement
 * (websocket.ts chain:add / pushChainItems), MCP tool policy
 * (MCP_CHAIN_ITEM_CAP), and client input gating (ChatInput/ChatPage) all
 * derive from that resolver, never from a literal.
 */
export const CHAIN_MAX_ITEMS = 50;
export const CHAIN_MAX_ITEMS_MIN = 1;
export const CHAIN_MAX_ITEMS_MAX = 500;

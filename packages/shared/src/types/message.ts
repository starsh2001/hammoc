/**
 * Message Types
 * Story 5.5: Attachment, ImageAttachment, IMAGE_CONSTRAINTS
 * Story BS-11: PDF attachment (Stage 1) — type union + PDF constraints
 */

// ===== Attachment Types =====

/**
 * Serializable attachment for shared use (client ↔ server)
 * Story 5.5: Image Attachment
 * Story BS-11: 'pdf' variant added
 */
export interface Attachment {
  id: string;
  type: 'image' | 'pdf';
  name: string;
  size: number;
  mimeType: string;
  data: string; // Base64 raw data
}

/**
 * Minimal attachment data for WebSocket transmission.
 * Despite the name, carries both images and PDFs (distinguished by mimeType) —
 * renamed in Stage 2 (BS-11 compatibility strategy).
 */
export interface ImageAttachment {
  mimeType: string;
  data: string; // Base64 raw data
  name: string;
}

/**
 * URL-based image reference for client rendering (replaces base64 data in broadcasts/history)
 * Story 27.2: Image Server Storage
 */
export interface ImageRef {
  url: string;
  thumbnailUrl?: string;
  mimeType: string;
  name: string;
}

/**
 * Image constraint constants.
 * MAX_COUNT is the shared cap for the combined attachment array (images + PDFs).
 */
export const IMAGE_CONSTRAINTS = {
  MAX_SIZE_BYTES: 10 * 1024 * 1024, // 10MB
  MAX_COUNT: 5,
  ACCEPTED_TYPES: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const,
  ACCEPT_STRING: 'image/png,image/jpeg,image/gif,image/webp',
} as const;

/**
 * PDF constraint constants (Story BS-11 Stage 1).
 * No MAX_COUNT here — PDFs share IMAGE_CONSTRAINTS.MAX_COUNT with images.
 */
export const PDF_CONSTRAINTS = {
  MAX_SIZE_BYTES: 20 * 1024 * 1024, // 20MB — base64-encoded ~26.6MB, fits the 32MB request cap
  ACCEPTED_TYPES: ['application/pdf'] as const,
} as const;

/**
 * Combined raw-size cap for the whole attachment array (images + PDFs).
 * Claude API caps the entire request body at 32MB; 20MB raw → ~26.6MB base64,
 * leaving headroom for system prompt / history / tool definitions.
 */
export const ATTACHMENT_TOTAL_MAX_SIZE_BYTES = 20 * 1024 * 1024; // 20MB

/**
 * File-input accept string covering all attachable types (images + PDF).
 */
export const ATTACHMENT_ACCEPT_STRING = `${IMAGE_CONSTRAINTS.ACCEPT_STRING},application/pdf`;

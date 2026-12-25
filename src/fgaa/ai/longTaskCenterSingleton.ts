import { createDefaultAiPersistenceAdapter, type AiPersistenceAdapter } from './aiPersistence';
import { LongTaskCenter } from './longTaskCenter';

/**
 * Lightweight singleton module so non-AI pages (such as WikiDetailViews voice batch tracking)
 * can subscribe to long-running tasks without statically pulling the entire 460 KB aiHostBridge
 * + AI runtime + battle verifier bundle into the Servant Detail chunk.
 */
export const sharedAiPersistence: AiPersistenceAdapter = createDefaultAiPersistenceAdapter();
export const sharedLongTaskCenter = new LongTaskCenter({ persistence: sharedAiPersistence });

-- 030: Webchat channels use the platform-wide "active" status (plan/025).
--
-- Webchat channels were created with status 'connected', while every other part of the platform (sending, billing
-- channel limits, campaigns, webhooks) treats a live channel as 'active'. The result: agents could not reply to
-- webchat conversations from the team inbox ("This channel is disconnected. Reconnect it in Channels to send
-- messages.") and webchat channels were not counted against plan channel limits.
--
-- Data-only, idempotent (a second run matches no rows). Rollback (manual, only if ever needed):
--   UPDATE channels SET status = 'connected' WHERE type = 'webchat' AND status = 'active';

UPDATE channels
   SET status = 'active'
 WHERE type = 'webchat'
   AND status = 'connected';

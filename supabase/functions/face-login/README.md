# Face login challenge flow

Face login still uses the existing face-api descriptor, `user_face_templates`,
Supabase Auth, and the password sign-in path. Face sign-in now uses two calls to
the public `face-login` Edge Function:

1. `{"action":"challenge"}` creates a server-stored challenge and returns its
   UUID, both head-turn actions in randomized order, and expiry.
2. `{"action":"verify", ...}` submits the descriptor, challenge UUID, and
   measured yaw for each turn. The Edge Function atomically consumes the
   challenge before checking the response and matching the existing template.

Challenges expire after 120 seconds, are bound to the issuing IP hash, and can
be consumed once. The challenge table and its RPCs are available only to
`service_role`. Challenge issuance has its own IP rate limit; verification keeps
the existing face-login attempt limit.

## Deployment

Apply `supabase/063_face_login_challenge_liveness.sql`, then
`supabase/064_face_login_head_turn_challenges.sql`, and run the 064 acceptance
script before deploying the updated `face-login` Edge Function and frontend.
Deploy the Edge Function and frontend together: older frontends or functions
using the three-action contract will not work with the two-turn challenge.
Password sign-in and existing face template rows remain unchanged.

Keep the function's JWT verification setting disabled because it must be
callable before a user has signed in. The server-side rate limit, challenge
state, IP binding, expiry, action order, and action measurements provide the
controls for this pre-authentication endpoint.

## Security limitation

The browser uses the existing face-api landmarks to report head yaw for the
left and right turns. The Edge Function validates those values against the
stored randomized challenge and rejects expired or reused challenge IDs. It
does not receive or independently process camera frames. A modified client can
fabricate the measurements, so this is a capstone-level anti-replay
improvement, not robust presentation-attack detection or proof of a genuine
camera. Keep password login available; stronger production assurance requires
server-side image analysis/PAD or another authentication factor.

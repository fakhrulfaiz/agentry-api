# Buttons in a browser's notification

Paired accounts already had buttons under a notification. A browser's push message now carries them too.

## Wire

- A push message has `actions?: [{ action, title }]`, at most two. `action` is `<verb>:<id>`, the value a paired account's button has.
- `POST /v1/agents/notifications/press { value }` answers `{ object: "agent.notification_press", done, message }`, for the signed-in owner only. It gives no right of its own: the request must belong to a chat of the owner and still wait. `done: false` is a 200 with the reason in `message`.
- `PUT /v1/agents/notifications { buttons: false }` sends messages without buttons. On when never set.

## Which buttons

- An approval: Approve and Deny. "Always allow" stays in Agentry.
- A question with one or two choices of at most 24 characters each: the choices.
- A problem: its first two actions.
- A sign-in, a key, a summary of several things, a finished answer, a test: none.

Nothing approves or answers what cannot be read whole: a text over 300 characters, no text, or a text dropped because the message was too big leaves Deny only (none for a question). Paired accounts are as before.

## Limits

- The check is on the text Agentry sends. A device may still shorten what it shows.
- Some tools shorten their own approval sentence before it gets here (long arguments); the chat's card shows the same sentence.

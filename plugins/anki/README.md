# Anki

Flashcards from wherever the reading happened: an agent turns a chat, a Slack
thread or an issue into Anki cards, and a workflow asks what is due. It talks
to the Anki desktop application through
[AnkiConnect](https://ankiweb.net/shared/info/2055492159), the add-on that lets
other programs reach Anki - Anki has no API of its own.

It brings a connection kind of its own, **AnkiConnect**. Install the add-on in
Anki (code `2055492159`), keep Anki running, and add a connection with the
add-on's address - `http://localhost:8765` when Anki runs on the same machine as
the server. The connection page explains the rest: reaching Anki on another
machine, and the optional API key, which goes in the connection's credential
with **API key** as its authentication. **Test** on that page asks the address
whether it is AnkiConnect, so a wrong address or a wrong key fails there rather
than on the first card.

Every call takes the connection as its first argument, `anki` - picked from a
list in a workflow, passed by id from an agent:

- `decks`, `noteTypes` - what there is to add to.
- `findNotes` - Anki's own search syntax, as typed in its browser.
- `addNote` - one note, Basic or Cloze or a note type of your own; a duplicate
  is refused rather than added twice.
- `addBasicNotes` - several at once, each added or skipped with the reason.
- `moveToDeck` - notes with all their cards, or single cards, to another deck,
  their review history kept. Makes the deck where there is none, and answers
  which deck each card came from.
- `deleteNotes` - notes by id, with their cards and review history; it cannot be
  undone. Answers what was deleted and which ids were not there.
- `dueCards` - how many cards are due, with both sides of each.
- `findCards` - cards by what they say, in the same search syntax, due or not,
  each with the id the calls below take.
- `cards` - cards by id: both sides, and when each answer would show one next.
- `picture` - one picture out of Anki's media folder, by its file name.
- `answerCards` - record how each card went, 1 Again to 4 Easy, as Anki's
  buttons do. Only a due card is answered; anything else is skipped with the
  reason.
- `suspendCards`, `unsuspendCards` - set a card aside, and bring it back.
- `sync` - with AnkiWeb, so new cards reach your phone.

A card's pictures are not dropped: its text says `[picture: file]` where one
was, and `dueCards` and `cards` fetch each picture into the session's store
under a key, so an agent can look at it with `picture_view` - a card whose
question is only a picture can be asked like any other.

All of them are offered to agents as tools, with two skills: writing cards worth
reviewing, and taking somebody through their due cards so that each answer is
recorded in Anki. Calls run through the server under `NETWORK_REQUEST`, so the
installation's proxy rules govern where they may go.

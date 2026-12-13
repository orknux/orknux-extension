# TubeAlfred

Public YouTube, read by an agent through [TubeAlfred](https://tubealfred.com):
what a video says - its transcript, in the language asked for - what people
say about it, what a channel publishes, what a search finds and what is
trending. TubeAlfred is an independent service for public YouTube data, called
with a TubeAlfred API key: there is no YouTube API key to make and no YouTube
quota to manage.

**It only reads.** TubeAlfred offers no call that posts, likes, subscribes or
edits, and there is none here; private YouTube Studio analytics are not
reachable either.

## The tools

| tool | what it answers |
|------|-----------------|
| `tubealfred_search` | videos, Shorts, channels and playlists matching some words, filtered by type, upload date, duration or one channel |
| `tubealfred_hashtag` | the videos and Shorts under a hashtag |
| `tubealfred_video` | a video's title, channel, counts, date, duration, keywords and description; with `enhanced`, its category, chapters and live state |
| `tubealfred_transcript` | what is said in a video, a line each with its `[m:ss]`, in windows of `maxChars` with a `nextOffset` to read on, and the caption tracks it has |
| `tubealfred_comments` | a video's comments, top or newest first, with each one's likes and reply count |
| `tubealfred_replies` | the replies to one comment |
| `tubealfred_channel` | who a channel is - subscribers, counts, description, links; with `about`, its About section |
| `tubealfred_channelTab` | a channel's videos, Shorts, streams, playlists or community posts |
| `tubealfred_playlist` | a playlist and its videos in order |
| `tubealfred_trending` | trending videos, or trending Shorts |
| `tubealfred_related` | the videos YouTube shows beside one |
| `tubealfred_resolve` | what a YouTube link points at, and the ids in it |
| `tubealfred_usage` | the account's credits and usage, and the requests left this minute |

Every call takes the connection to ask as its first argument, `tubealfred` -
picked from a list in a workflow and passed by id from an agent. Every call that
takes a video, a channel or a playlist takes the link somebody pasted as well as
an id: `watch?v=`, `youtu.be/`, `/shorts/`, `/live/`, `/channel/UC...`, `/@handle`,
`list=`. A list that has more answers a `continuation`; passed back, it reads
the next page.

A long transcript is not handed over whole. It comes back in windows - 8,000
characters unless asked otherwise, 50,000 at most - each ending on a line, with
`nextOffset` to read on from; every window is a request of its own, so an agent
reads on only when what it needs was not in the part it has.

It brings one skill, **Researching YouTube with TubeAlfred**: read the
transcript rather than guess from a title, page only when what is there does
not answer, report comments as what commenters said, and link what it talks
about.

## What a call costs

TubeAlfred charges credits from one wallet per team
([pricing](https://tubealfred.com/pricing.md)): one for most calls, one for a
transcript that exists and none for one that does not, and for comments and
replies one per twenty fetched with five at least - so up to a hundred cost the
same as twenty. Failed calls cost nothing. A free account has 50 credits a
month. The limit is 60 requests a minute per key; a `429` is passed on with its
`Retry-After`, which the server waits out before asking again.

## Setting one up

Make an API key at <https://tubealfred.com/app/api-keys> with the
**youtube.read** scope, and **billing.read** too if `tubealfred_usage` should
work. TubeAlfred shows the whole key only once; it starts `ta_live_` or
`ta_test_`.

Add a **TubeAlfred** connection: leave the URL at `https://api.tubealfred.com`,
set the authentication to *API key* and paste the key as the secret.
**Transcript language** is optional - the caption language asked for where a
call names none (`en`, `pl`, `pt-BR`); empty, the video's own.

Testing the connection reads the account's usage, which costs nothing. A key
without billing.read is then tried once more with a request TubeAlfred refuses
as invalid only after the key and its youtube.read scope have passed, so the
test says whether the key can read YouTube without spending a credit.

## Where the key goes

The key is sent as `Authorization: Bearer` to `https://api.tubealfred.com` and
nowhere else. The address of every request is built in the plugin from that one
origin, and the connection's URL is only compared with it: anything but that
host, over https on port 443 - another host, a port, a user before an `@` - is
refused before anything is sent. No address a response or a model gives is ever
one the key goes to; a link passed to `tubealfred_resolve` travels to
TubeAlfred as a value, and nothing fetches it. Every id, handle, continuation
and search word is checked and encoded before it goes into a path or a query.
The key is never part of an answer or an error, and is taken out of a response
were TubeAlfred ever to echo it.

## Proxy rules

Calls are made by the server under `NETWORK_REQUEST`, so the installation's
proxy rules decide whether they may go. Allow `api.tubealfred.com`.

## Where the API shape came from

TubeAlfred publishes its REST API, and that is what this follows: the OpenAPI
3.1 document at <https://tubealfred.com/openapi.json> (API version 1.0.0), the
reference at <https://tubealfred.com/docs> - one file at
<https://tubealfred.com/llms-full.txt>, with the example answers, error bodies
and the response envelope `{"status": "success", "data": {...}}` - the
authentication guide at <https://tubealfred.com/auth.md> and the prices and
limits at <https://tubealfred.com/pricing.md>, as they stood in December 2026.

The one call those do not document is the account's usage,
`GET /v1/billing/usage`, which is taken from the official CLI,
[`@tubealfred/cli`](https://www.npmjs.com/package/@tubealfred/cli) 0.1.8 - its
`billing-usage` command, read from the published package rather than run. Its
answer has no documented shape, so `tubealfred_usage` passes it on as
TubeAlfred gives it, with anything named like a key or a token taken out.

This was written and tested against a stub that answers as that documentation
says, not against the live service with a real key; the field names a list
item carries are read leniently for that reason.

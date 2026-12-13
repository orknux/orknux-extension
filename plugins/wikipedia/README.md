# Wikipedia

What the world has already written down, read by an agent: who somebody was,
what a term means, when something happened, what the article is called in
another language. It searches, reads an article's opening or one of its
sections, follows a link to the next article, and reads the day's front page.

**It only reads.** There is no call here that edits a page, and none is
planned - an encyclopedia written by people is not a place for a model's
drafts.

## The tools

| tool | what it answers |
|------|-----------------|
| `wikipedia_search` | matching articles, best first, with a snippet and a url; searches Wikipedia's suggested spelling when the words find nothing |
| `wikipedia_summary` | an article's description and lead section, after any redirect; on a disambiguation page, the articles it points at |
| `wikipedia_sections` | an article's outline - number, level, heading and size of each section |
| `wikipedia_read` | an article's plain text, whole or one section, in windows of `maxChars` with a `nextOffset` to read on |
| `wikipedia_links` | the articles an article links to, alphabetically |
| `wikipedia_categories` | the categories an article is in, without the maintenance ones |
| `wikipedia_languages` | the same article in other language editions, or in the one named |
| `wikipedia_random` | random articles, each with its opening sentences |
| `wikipedia_featured` | a day's front page: featured article, most read, news, on this day, picture of the day |

Every call takes the wiki to ask as its first argument, `wikipedia` - a
Wikipedia connection, picked from a list in a workflow and passed by id from an
agent. Every call that takes a title also takes a Wikipedia link instead - its
host decides the language and, for `read`, its `#fragment` the section. A link
to another project than the connection's - a Wiktionary entry, a Commons file
read through a Wikipedia connection - is refused rather than read as a
Wikipedia title. And
every call takes `language` last, so one agent can read the Polish article and
the English one in the same turn without a second connection.

It brings one skill, **Looking something up on Wikipedia**: search before
guessing a title, read the summary first and then only the section that
answers, treat a disambiguation page as a question, and give the article's
url with the answer.

## Setting one up

The plugin brings a connection kind of its own, **Wikipedia**, and has no
settings of its own. Add one connection per edition an agent should read by
default - *Wikipedia (en)*, *Wikipedia (pl)* - and leave the URL as it is and
the auth at None: Wikipedia needs no account and no key. Its three fields are
all optional:

| field | when empty | |
|-------|------------|---|
| Language | `en` | the language edition - `de`, `pl`, `simple` |
| Project | `wikipedia.org` | any Wikimedia project on MediaWiki - `wiktionary.org`, `wikivoyage.org`, `wikiquote.org`; a whole host such as `commons.wikimedia.org` is used as it is |
| Contact | left out | how Wikimedia can reach whoever runs this installation - see below |

Testing the connection asks the wiki what it is, and answers its name, its
language and its MediaWiki version - so a mistyped language says so there
rather than as an empty search later.

## The User-Agent

[Wikimedia's User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy)
asks every client of its API to say what it is and how to reach whoever runs
it, and blocks clients that do not. Every request this plugin makes carries

    Orknux-Wikipedia-plugin/<version> (https://github.com/michjak-szymanski/orknux-extension; <contact>)

where `<contact>` is the connection's Contact field - an address or a web page of the
installation's operator - and is left out when the field is empty. Nothing
else is put there: no address of anybody's reaches the header unless an
administrator typed it into that field. Filling it in is the polite thing for
an installation that will ask a lot.

The rest of the etiquette is the plugin's own: every action API request carries
`maxlag=5`, so when Wikipedia's replicas fall behind the call is refused with
the wait rather than adding to the load, and a `429` is passed on with its
`Retry-After`, which the server waits out before asking again. Answers are
trimmed for a model - plain text, no markup, a section rather than an article
where one was asked for.

## Proxy rules

Calls are made by the server under `NETWORK_REQUEST`, so the installation's
proxy rules decide whether they may go. Allow

- `*.wikipedia.org` - every language edition, and
- `*.wikimedia.org` - where the picture of the day lives,

and the matching host for any other project a connection names, such
as `*.wiktionary.org`. A call the rules refuse says which host to allow.

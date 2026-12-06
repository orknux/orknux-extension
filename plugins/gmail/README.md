# Gmail

Mail sent from a Google account by a workflow or an agent, through Gmail's own
SMTP server: to, cc and bcc, text or HTML, files, and a reply that lands in the
thread it answers. It sends and nothing else - reading a Gmail inbox is the
server's own `mail_list` and `mail_read`, through a **Gmail (inbox)**
connection, and `mail_read` answers the `messageId` a reply here names.

**It brings two kinds to Add Connection: Gmail (send) and Gmail (inbox).**
Both are presets of the server's built-in mail connections, not kinds of their
own: choosing one opens the ordinary Email (SMTP) or Email inbox (IMAP) form
with Gmail's server filled in and the steps below beside it, so only your
Google address and an app password are left to type. What is saved is an
ordinary mail connection, labelled Gmail in the list.

**One capability, `MAIL_SEND`.** The server speaks SMTP and keeps the
password; the plugin hands it a connection and a message, and never holds the
login. The address a mail leaves as and the server it leaves through are the
connection's. Needs Orknux 1.4.14 or later.

## Setting it up

Google no longer takes an account's own password over SMTP, so the account
needs an **app password** - a 16-letter password for one program, which can be
revoked on its own:

1. Turn on **2-Step Verification** for the Google account, if it is not on
   already: [myaccount.google.com/security](https://myaccount.google.com/security).
2. Make an app password at
   [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords) -
   name it Orknux - and copy the 16 letters it shows once. A Google Workspace
   account whose administrator has turned app passwords off cannot do this;
   ask them, or send through their SMTP relay instead.
3. In the workspace, **Integrations → + Add Connection → Gmail (send)**. The
   server is filled in - `smtp.gmail.com`, port `587` with **STARTTLS**; `465`
   with **TLS** works too, where a firewall allows only that - so what is left
   is:
   - **Username** - the Google address, `you@gmail.com`
   - **Password** - the app password, spaces or not. It is kept encrypted and
     never shown again, or it can read a workspace secret instead.
   - **From Address** is the same address unless you type another.

   **Test Connection** signs in without sending anything. An Email (SMTP)
   connection to `smtp.gmail.com` typed in by hand does exactly as well.
4. On the workspace's **Plugins** page, accept `MAIL_SEND` for Gmail and choose
   that connection under **gmail** - the account every call uses unless it names
   another.
5. An agent sends from an account it was granted: give it the connection under
   its **Connections**, and switch on `gmail_send` and `gmail_reply`.
6. To let agents read the inbox as well, add **Gmail (inbox)** the same way -
   `imap.gmail.com`, port `993` with **TLS**, folder `INBOX`, filled in - with
   the same address and app password, after making sure **IMAP access** is on
   under Gmail's **Settings → Forwarding and POP/IMAP**. An agent granted it
   is offered the server's `mail_list` and `mail_read`, which read and never
   mark, move or delete; `gmail_reply` answers what they found in its thread.

Gmail sends as the account, or as an address added to it under **Send mail
as** in Gmail's settings; another From is rewritten by Google. A free account
sends to at most 500 people a day, a Workspace one 2000.

## What it offers

| Function | Does |
|---|---|
| `send(to, subject, text, html, cc, bcc, replyTo, fromName, attachments, gmail)` | Sends a mail. Addresses are separated by commas; `html`, where given, is shown, with `text` as the fallback; a file is `{ filename, contentType, base64 }` or `{ filename, text }`. |
| `reply(to, subject, text, inReplyTo, references, html, cc, attachments, gmail)` | Answers a mail in its thread: `inReplyTo` is its Message-ID, `references` the thread before it; `Re:` goes on the subject once. |

Both answer the Message-ID the mail was sent with - what a reply to it names,
and what Gmail can be searched by (`rfc822msgid:`) - and who it went to.
Every argument after `text` may be left out; `gmail` left empty is the account
chosen on the Plugins page.

Agents get both as `gmail_send` and `gmail_reply`, with one difference: a file
is named by the **key** the tool that made or kept it answered -
`[{ "key": "picture.1k3af9", "filename": "chart.png" }]` - never as bytes.

A refusal comes back in Gmail's own words. A login Gmail turns down (`535`)
is nearly always the account's own password where an app password belongs, and
says so; a server that was busy says the mail may go through if tried again.
All of a mail's files together are held to the server's plugin upload limit,
10 MB unless an administrator changed it; Gmail itself takes 25 MB.

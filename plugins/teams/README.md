# Microsoft Teams

Teams has no Socket Mode, so the receiving half is a Teams **outgoing
webhook** — the one delivery Teams offers that needs no Azure application, no
Graph consent and no subscription to renew — pointed at one of this
installation's webhook triggers, with the HMAC verified by a function here.
The sending half posts back through an incoming webhook the workspace names.

Wrapped as functions for workflows and fronted as tools for agents, like
every plugin in this repository.

## The Teams page

Under Admin, the plugin adds a page called **Teams** that builds the app
package Teams takes for a bot: `manifest.json` and the two icons, zipped. Fill
in the bot's app ID (the Azure Bot's Microsoft App ID), the names and the
publisher's four addresses, download it, and upload it in Teams under Apps ->
Manage your apps -> Upload an app. The bot's ID is also the app's, so a
package made again with a higher version updates the app rather than adding a
second one.

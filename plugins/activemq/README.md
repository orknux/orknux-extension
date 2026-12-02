# ActiveMQ

A message broker's queues and topics, read from a workflow or by an agent: how
deep each queue is and whether anything consumes it, what is waiting on a
dead-letter queue and why, and a message sent to a queue or a topic.

Both brokers that carry the name are spoken to - **ActiveMQ Classic** (5.x and
6.x) and **ActiveMQ Artemis**, which Amazon MQ and Red Hat AMQ are built on -
through their management API, Jolokia, which each serves beside its web
console. Which one a connection reaches is found out from its address.

It brings a connection kind of its own, **ActiveMQ**. Add one per broker with
the web console's root as its URL, `http://activemq:8161`, and **Basic** with a
console user's `user:password` as the secret. Testing the connection says which
broker answered and its version.

Every call takes the connection to ask as its first argument, `activemq`, so
production and staging are two connections in one workspace.

| Call | What it does |
|---|---|
| `broker` | Classic or Artemis, name, version, uptime, and how many queues, topics, waiting messages and consumers |
| `listQueues` | Each queue's depth, consumers, and messages added and consumed |
| `listTopics` | Each topic's subscribers and messages published |
| `browseQueue` | The messages waiting on a queue - text, properties, redelivered - read without taking them |
| `send` | One persistent text message to a queue or a topic, with string properties |

Browsing never takes a message off its queue, and nothing is purged, moved or
deleted: `send` is the one write. On Classic a message is sent through the
broker's REST API so it is persistent; where that API is switched off it falls
back to the management send, which Classic makes non-persistent, and the answer
says so.

Calls run through the server under `NETWORK_REQUEST`, so the installation's
proxy rules govern where they may go. A Classic broker whose console listens
only on 127.0.0.1 - the default in its `jetty.xml` - has to be told to listen
on an address the server can reach.

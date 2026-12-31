# Collections

A collection keeps data that people and agents reuse across tasks, such as product listings checked on a shop. Admins open it under **Settings › Collections**.

An admin creates a collection with **New collection**: a title, fields defined like a step's fields, and a primary key, the text or link field whose value identifies a record. Admins and the members a collection lists see and edit its records; nobody else sees the collection. No two collections have the same title.

To keep records of something defined under **Settings › Data types**, such as suppliers, choose **New collection** on that data type. The collection has exactly its fields; in the collection you only choose how they show. When the data type changes, its collections change with it, and so do their records: a text that is a number becomes one, a single value becomes a list of one. If something has no place any more, such as the values of data you removed, you see what and in how many records, and nothing changes until you accept that. Data that is a collection's primary key can't go. A data type stays as long as a collection has it.

Use **New record** to add a record, and click a record to change it. Saving a record whose key the collection already holds replaces that record, files included. **Delete record** on a record's page removes it with its files; while a record of another collection or a ticket's step links it, it stays until those links are gone. Search finds records by any of their text values.

Turn off **Show in table** on a field to keep it out of the records table; it still shows when you open a record. Fields in a group with multiple entries work the same way: an entry's hidden fields show under its **Details**.

Admins can turn on **Reorder** above the collection's table and use the arrows above each column to move it left or right. Each move saves automatically, and the same column order appears wherever the collection's records are shown, including steps.

Once a collection has records, its admin can add fields, change which show in the table, remove a field no record holds, and add, rename or remove a select's options as long as no record holds one it loses, but can't otherwise change the fields it has or its primary key. A select set to **Multiple choices** holds several of its options, and filtering on one finds the records holding it.

A field of type **Link** names one record of another collection, such as the shop product a sheet of technical data describes; clicking it opens that record. In a data type, choose a collection under **Records of collections** for the same. The record it leads to lists what links it under **Linked from**. Once set, a link can be removed but not pointed to another record: remove it and save first. With a link as its primary key, a collection holds at most one record per linked record.

## Records in a step

A step field of type **Collection records** lists the records of one collection that belong to the ticket, in the collection's own table. **Link record** picks one the collection holds, **New record** adds one to the collection and links it, and clicking a record edits it in the collection, for every ticket that links it. Unlinking a record leaves it in the collection. Whoever sees the step sees the records it links; linking, adding and editing them needs access to the collection.

## Agents

Give an agent the **Collections** capability to let it look records up and save them. Like a person, it reads published collections and those that list it as a member, and saves to those it is a member of; with the admin role it reads and saves to every collection.

## From your own tools

An MCP client such as Claude Code, or a script, works with T45 as you do. On the **Access tokens** collection's page, create a token: the client sends it as `Authorization: Bearer <token>` with each request, and acts as the person in its record, with their role and collection access. The token shows only once, since its record keeps only a fingerprint of it; deleting the record ends it. Whoever can edit this collection can create a token acting as anyone, so keep it to admins.

## Secrets and API keys

A collection's text field can be a **Secret**, such as an API key: once saved, people and agents see only its last characters, and saving the record again keeps it unless you type a new one. Agents call their model's provider (Anthropic, OpenAI, OpenCode Go) with the keys in the **API keys** collection, each run with one of its provider's keys at random. When a provider refuses a key (invalid, out of credit, forbidden or capped), T45 writes why in its **Refusal** field and later runs skip it until you clear that field. An agent runs on its model while that model's provider has a key that works, then on its **Fallback model**, then on its **Last resort model**, DeepSeek on OpenCode Go unless you choose another; the run that hit the refusal starts again on the next key or model. Only admins see this collection.

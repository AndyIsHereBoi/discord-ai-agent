import { SlashCommandBuilder } from "discord.js";

export const commandDefinitions = [
  new SlashCommandBuilder()
    .setName("search")
    .setDescription("Search past conversations")
    .addStringOption((option) =>
      option.setName("query").setDescription("Words to search for").setRequired(true).setMaxLength(200),
    ),
  new SlashCommandBuilder()
    .setName("model")
    .setDescription("View or change the model")
    .addSubcommand((sub) =>
      sub
        .setName("set")
        .setDescription("Change this chat's model")
        .addStringOption((option) =>
          option
            .setName("model")
            .setDescription("Provider/model")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("default")
        .setDescription("Set the default model for new chats")
        .addStringOption((option) =>
          option
            .setName("model")
            .setDescription("Provider/model")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    ),
  new SlashCommandBuilder()
    .setName("pricing")
    .setDescription("View model prices and peak windows")    .addSubcommand((sub) =>
      sub
        .setName("edit")
        .setDescription("Edit a model's prices in MODELS.json")
        .addStringOption((option) =>
          option
            .setName("model")
            .setDescription("Provider/model")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    ),
  new SlashCommandBuilder().setName("chat").setDescription("Show info and spend for this chat"),
  new SlashCommandBuilder().setName("new").setDescription("Create or restore the #create-chat channel"),
  new SlashCommandBuilder().setName("archive").setDescription("Mark this chat as archived"),
  new SlashCommandBuilder().setName("delete").setDescription("Delete this chat"),
  new SlashCommandBuilder()
    .setName("system")
    .setDescription("Agent system prompt")
    .addSubcommand((sub) => sub.setName("prompt").setDescription("Edit the system prompt")),
  new SlashCommandBuilder().setName("settings").setDescription("Show the settings panel location"),
  new SlashCommandBuilder()
    .setName("web")
    .setDescription("Search the web")
    .addStringOption((option) =>
      option.setName("query").setDescription("Search query").setRequired(true).setMaxLength(400),
    ),
  new SlashCommandBuilder()
    .setName("browse")
    .setDescription("Fetch a web page as markdown")
    .addStringOption((option) =>
      option.setName("url").setDescription("http(s) URL").setRequired(true).setMaxLength(1000),
    ),
  new SlashCommandBuilder()
    .setName("screenshot")
    .setDescription("Render a page in headless Chromium and attach a screenshot")
    .addStringOption((option) =>
      option.setName("url").setDescription("http(s) URL").setRequired(true).setMaxLength(1000),
    )
    .addBooleanOption((option) =>
      option.setName("full_page").setDescription("Capture the entire page"),
    ),
  new SlashCommandBuilder()
    .setName("personality")
    .setDescription("Manage personalities (personalities.json)")
    .addSubcommand((sub) => sub.setName("list").setDescription("List personalities"))
    .addSubcommand((sub) =>
      sub
        .setName("use")
        .setDescription("Set the personality for this chat")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("Personality name")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("default")
        .setDescription("Set the default personality for new chats")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("Personality name")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName("add").setDescription("Add a personality with a modal"),
    )
    .addSubcommand((sub) =>
      sub
        .setName("remove")
        .setDescription("Remove a personality")
        .addStringOption((option) =>
          option
            .setName("name")
            .setDescription("Personality name")
            .setRequired(true)
            .setAutocomplete(true),
        ),
    ),
  new SlashCommandBuilder()
    .setName("limits")
    .setDescription("Check Brave Search API quota and rate limits"),
  new SlashCommandBuilder()
    .setName("tools")
    .setDescription("Toggle web tools for this chat"),
].map((command) => command.toJSON());

const MODULE_NAME = "rolltable-requester";
const TEMPLATE_PATH = `/modules/${MODULE_NAME}/templates`;
const WHISPER_FN = "cheekyWhisper";
const PUBLIC_FN = "publicChat";
const MAKE_ROLL_FN = "makeRoll";

const RT_CLASS = "RollTable";
const MAX_DEPTH = 10;

let socket;


// Resolve a nested roll-table result from the world or a compendium.
async function getDocIfRollTable(tableResult) {
  const subtype =
    "documentUuid" in tableResult
      ? tableResult.documentUuid.split(".")[0]
      : tableResult.documentCollection;
  const subid =
    "documentUuid" in tableResult
      ? tableResult.documentUuid.split(".").at(-1)
      : tableResult.documentId;
  if (subtype === RT_CLASS) {
    return game.tables.get(subid);
  }
  const midtype =
    "documentUuid" in tableResult
      ? tableResult.documentUuid
          .replace(`${subtype}.`, "")
          .replace(`.${subid}`, "")
      : tableResult.documentCollection;
  const isCompendium = game.release.isNewer("13")
    ? subtype === "Compendium"
    : tableResult.type === CONST.TABLE_RESULT_TYPES.COMPENDIUM;
  if (isCompendium) {
    const collection = game.packs.get(midtype);
    if (collection && collection.documentClass.name === RT_CLASS) {
      return await collection.getDocument(subid);
    }
  }
}

// Return whether a table can currently produce at least one result.
function tableHasRollableOptions(table) {
  if (table.replacement) {
    return true;
  }
  const tableResults = table.results?.contents ?? table.data?.results ?? [];
  return tableResults.some((result) => !result.drawn);
}

// Warn the user when a no-replacement table has no results left to draw.
function warnIfTableIsExhausted(table) {
  if (tableHasRollableOptions(table)) {
    return false;
  }
  ui.notifications.warn(
    game.i18n.localize("RolltableRequester.TableOutOfOptions"),
  );
  return true;
}

// Roll a table, lock drawn results when replacement is disabled, and resolve nested tables.
async function getResultsFromTable(table, depth = 0, seen = {}) {
  const opts = { permanent: true, console: true };
  if (table.id in seen) {
    ui.notifications.warn(
      game.i18n.localize("RolltableRequester.CircularReferenceWarning"),
      opts,
    );
    return [];
  }
  if (depth >= MAX_DEPTH) {
    ui.notifications.warn(
      game.i18n.localize("RolltableRequester.NestedTableDepthWarning"),
      opts,
    );
    return [];
  }
  seen[table.id] = true;
  if (warnIfTableIsExhausted(table)) {
    return [];
  }
  const formula = table.formula ?? table.data.formula;
  let pRoll;
  let die;
  let results;
  do {
    pRoll = new Roll(formula);
    die = game.release.isNewer("12")
      ? await pRoll.roll()
      : await pRoll.roll({ async: true });
    results = table.getResultsForRoll(die.total);
    if (!table.replacement) {
      results = results?.filter((result) => !result.drawn);
    }
  } while (!table.replacement && !results?.length && tableHasRollableOptions(table));
  await pRoll.toMessage(
    {},
    {
      rollMode: "publicroll",
      create: true,
    },
  );
  console.log(`[RTR] Rolled a ${die.total} on ${table.name} (depth ${depth})`);
  if (!results?.length) {
    return [];
  }
  if (!table.replacement) {
    await Promise.all(results.map((result) => result.update({ drawn: true })));
  }
  return (
    await Promise.all(
      results.map(async (result) => {
        if (result.type === CONST.TABLE_RESULT_TYPES.TEXT) {
          return result;
        }
        const nextTable = await getDocIfRollTable(result);
        if (nextTable) {
          return getResultsFromTable(nextTable, depth + 1, { ...seen });
        }
        return result;
      }),
    )
  ).flat();
}

// Build the result card and send it privately to the GM through socketlib.
async function rolltableRequesterMakeRoll(table, playerName = game.user.name) {
  if (warnIfTableIsExhausted(table)) {
    return;
  }
  const results = await getResultsFromTable(table);
  console.log(`[RTR] Got results:`, results);
  if (!results?.length) {
    return;
  }
  const thanks = game.i18n.localize("RolltableRequester.PlayerThanks");
  const user = thanks.replace(/\[PLAYER\]/g, playerName);
  const cardTemplate = `${TEMPLATE_PATH}/result-card.html`;
  const cardData = {
    name: table.name,
    thumbnail: table.thumbnail,
    user,
    system: game.system.id,
    results: await Promise.all(
      results.map(async (r) => ({
        icon: r.icon,
        content:
          typeof r.getHTML === "function"
            ? await r.getHTML()
            : r.getChatText
              ? r.getChatText()
              : r.data.text,
      })),
    ),
  };
  const myHtml = game.release.isNewer("13.0.0")
    ? await foundry.applications.handlebars.renderTemplate(
        cardTemplate,
        cardData,
      )
    : await renderTemplate(cardTemplate, cardData);
  const drawChatData = {
    content: myHtml,
  };
  await socket.executeAsGM(PUBLIC_FN, drawChatData);
}

// Make a roll using a rollable-table ID.
async function makeRollById(tid) {
  if (!game.user.isGM) {
    return socket.executeAsGM(MAKE_ROLL_FN, tid, game.user.name);
  }
  const table = game.tables.get(tid);
  return rolltableRequesterMakeRoll(table);
}

// Make a roll using the rollable-table's name.
async function makeRollByName(tableName) {
  const table = game.tables.getName(tableName);
  return makeRollById(table.id);
}

// Run player-requested rolls on the GM client so drawn results can be updated.
async function makeRollAsGM(tid, playerName) {
  const table = game.tables.get(tid);
  return rolltableRequesterMakeRoll(table, playerName);
}

// Post a request card that lets a player make a roll by rollable-table ID.
async function requestRollById(
  tid,
  { blind, description } = { blind: false, description: false },
) {
  const tmplData = {
    name: "???",
    thumbnail: "icons/svg/d20-grey.svg",
    tid,
    system: game.system.id,
  };
  let table;
  table = game.tables.get(tid);
  if (warnIfTableIsExhausted(table)) {
    return table;
  }
  if (!blind) {
    tmplData.name = table.name;
    tmplData.thumbnail = table.thumbnail;
  }
  if (description) {
    tmplData.description = table.description;
    if (
      typeof tmplData.description === "string" &&
      tmplData.description.length &&
      !tmplData.description.includes("<")
    ) {
      const paras = tmplData.description
        .split(/\r?\n\r?\n/)
        .filter((x) => !!x.trim())
        .join("</p><p>");
      tmplData.description = `<p>${paras}</p>`;
    }
  }
  const cardTemplate = `${TEMPLATE_PATH}/request-card.html`;
  const myHtml = game.release.isNewer("13.0.0")
    ? await foundry.applications.handlebars.renderTemplate(
        cardTemplate,
        tmplData,
      )
    : await renderTemplate(cardTemplate, tmplData);
  const chatData = {
    user: game.user.id,
    content: myHtml,
  };
  ChatMessage.create(chatData, {});
  return table;
}

// Post a request card for a table found by name.
async function requestRollByName(
  tableName,
  opts = { blind: false, description: false },
) {
  const table = game.tables.getName(tableName);
  return await requestRollById(table.id, opts);
}

// Forward a rendered result card to the GM-only chat audience.
function cheekyWhisper(msg) {
  const chatMsg = {
    ...msg,
    whisper: ChatMessage.getWhisperRecipients("GM"),
  };
  ChatMessage.create(chatMsg);
}

// Create a public chat message without adding whisper recipients.
function publicChat(msg) {
  ChatMessage.create(msg);
}

// Expose the module's public API once Foundry initializes the module.
Hooks.once("init", async function () {
  globalThis.RolltableRequester = {
    requestRollById,
    requestRollByName,
    makeRollById,
    makeRollByName,
  };
});

// Register the socket handlers used to create GM-only or public result messages.
Hooks.once("socketlib.ready", () => {
  socket = socketlib.registerModule(MODULE_NAME);
  socket.register(WHISPER_FN, cheekyWhisper);
  socket.register(PUBLIC_FN, publicChat);
  socket.register(MAKE_ROLL_FN, makeRollAsGM);
});

// Handle clicks on request-card buttons after the application is ready.
Hooks.once("ready", async function () {
  $(document).on("click.rolltable-requester", ".rt-requester", function () {
    const c = $(this);
    const tid = c.data("tableid");
    makeRollById(tid);
  });
});

// Add roll and request actions to the roll-table sheet context menu.
Hooks.on("getRollTableContextOptions", async function (_, entries) {
  const menuId = "rolltable-requester";
  if (entries.some((e) => e.menuId === menuId)) {
    return;
  }
  // Add entries at the top.
  entries.unshift(
    {
      menuId,
      name: game.i18n.localize("RolltableRequester.MenuMakeRoll"),
      icon: '<i class="fas fa-dice-d20"></i>',
      callback: (target) => makeRollById(target.dataset.entryId),
    },
    {
      name: game.i18n.localize("RolltableRequester.MenuRequestRoll"),
      icon: '<i class="fas fa-question-circle"></i>',
      condition: game.user.isGM,
      callback: (target) => requestRollById(target.dataset.entryId),
    },
    {
      name: game.i18n.localize("RolltableRequester.MenuRequestBlindRoll"),
      icon: '<i class="fas fa-eye-slash"></i>',
      condition: game.user.isGM,
      callback: (target) =>
        requestRollById(target.dataset.entryId, { blind: true }),
    },
    {
      name: game.i18n.localize("RolltableRequester.MenuRequestDescRoll"),
      icon: '<i class="fas fa-book-sparkles"></i>',
      condition: game.user.isGM,
      callback: (target) =>
        requestRollById(target.dataset.entryId, { description: true }),
    },
  );
});

// Add the same actions to the roll-table directory context menu.
Hooks.on("getRollTableDirectoryEntryContext", async function (_, entries) {
  const menuId = "rolltable-requester";
  if (entries.some((e) => e.menuId === menuId)) {
    return;
  }
  // Add entries at the top.
  entries.unshift(
    {
      menuId,
      name: game.i18n.localize("RolltableRequester.MenuMakeRoll"),
      icon: '<i class="fas fa-dice-d20"></i>',
      callback: (target) => makeRollById(target.data("document-id")),
    },
    {
      name: game.i18n.localize("RolltableRequester.MenuRequestRoll"),
      icon: '<i class="fas fa-question-circle"></i>',
      condition: game.user.isGM,
      callback: (target) => requestRollById(target.data("document-id")),
    },
    {
      name: game.i18n.localize("RolltableRequester.MenuRequestBlindRoll"),
      icon: '<i class="fas fa-eye-slash"></i>',
      condition: game.user.isGM,
      callback: (target) =>
        requestRollById(target.data("document-id"), { blind: true }),
    },
    {
      name: game.i18n.localize("RolltableRequester.MenuRequestDescRoll"),
      icon: '<i class="fas fa-book-sparkles"></i>',
      condition: game.user.isGM,
      callback: (target) =>
        requestRollById(target.data("document-id"), { description: true }),
    },
  );
});

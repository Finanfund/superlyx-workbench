import { REVTEX_ORCID_HOOK } from "./lyx-export-normalizer.mjs";
import { executableTexMask, unconditionalTexCommandOffsets } from "./tex-source-preservation.mjs";

function isEscaped(source, index) {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function skipSpaceAndComments(source, start) {
  let cursor = start;
  while (cursor < source.length) {
    if (/\s/.test(source[cursor])) {
      cursor += 1;
      continue;
    }
    if (source[cursor] === "%" && !isEscaped(source, cursor)) {
      while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
      continue;
    }
    break;
  }
  return cursor;
}

function balancedGroup(source, start, open = "{", close = "}") {
  if (source[start] !== open) return null;
  let depth = 0;
  for (let cursor = start; cursor < source.length; cursor += 1) {
    if (source[cursor] === "%" && !isEscaped(source, cursor)) {
      while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
      continue;
    }
    if (source[cursor] === open && !isEscaped(source, cursor)) depth += 1;
    if (source[cursor] === close && !isEscaped(source, cursor)) {
      depth -= 1;
      if (depth === 0) return { end: cursor + 1, value: source.slice(start + 1, cursor) };
    }
  }
  return null;
}

function commandCalls(source, name) {
  const calls = [];
  const pattern = new RegExp(`\\\\${name}(?![A-Za-z@])`, "g");
  const mask = executableTexMask(source);
  const matches = [...mask.matchAll(pattern)];
  const unconditional = unconditionalTexCommandOffsets(mask, matches.map((match) => match.index));
  for (const match of matches) {
    if (!unconditional.has(match.index)) continue;
    let argumentStart = skipSpaceAndComments(source, match.index + match[0].length);
    const optionalArguments = [];
    while (source[argumentStart] === "[") {
      const optional = balancedGroup(source, argumentStart, "[", "]");
      if (!optional) break;
      optionalArguments.push(optional.value);
      argumentStart = skipSpaceAndComments(source, optional.end);
    }
    const argument = balancedGroup(source, argumentStart);
    if (!argument) continue;
    calls.push({
      command: name,
      start: match.index,
      end: argument.end,
      argumentStart,
      argument: argument.value,
      optionalArguments,
      text: source.slice(match.index, argument.end)
    });
  }
  return calls;
}

function preamble(source) {
  const begin = /\\begin\s*\{document\}/.exec(executableTexMask(source));
  return source.slice(0, begin?.index ?? source.length);
}

function hasExplicitDocumentFontColor(source) {
  const sourcePreamble = executableTexMask(preamble(source));
  if (/\\(?:definecolor|colorlet)\s*\{document_fontcolor\}/.test(sourcePreamble)) return true;
  let depth = 0;
  for (let cursor = 0; cursor < sourcePreamble.length; cursor += 1) {
    if (sourcePreamble[cursor] === "\\" && !isEscaped(sourcePreamble, cursor)) {
      const command = sourcePreamble.slice(cursor).match(/^\\([A-Za-z@]+)/)?.[1];
      if (depth === 0 && command === "color") return true;
    }
    if (sourcePreamble[cursor] === "{" && !isEscaped(sourcePreamble, cursor)) depth += 1;
    if (sourcePreamble[cursor] === "}" && !isEscaped(sourcePreamble, cursor)) depth = Math.max(0, depth - 1);
  }
  return false;
}

function packageCalls(source) {
  return [...commandCalls(source, "usepackage"), ...commandCalls(source, "RequirePackage")]
    .map((call) => ({
      ...call,
      packages: executableTexMask(call.argument).split(",").map((item) => item.trim()).filter(Boolean)
    }))
    .sort((left, right) => left.start - right.start);
}

function controlSequence(source, start) {
  const cursor = skipSpaceAndComments(source, start);
  if (source[cursor] !== "\\") return null;
  const word = source.slice(cursor + 1).match(/^[A-Za-z@]+/);
  if (word) return { name: word[0], end: cursor + 1 + word[0].length };
  if (cursor + 1 < source.length) return { name: source[cursor + 1], end: cursor + 2 };
  return null;
}

function commandDefinitions(source) {
  const definitions = [];
  const pattern = /\\(newcommand|renewcommand|providecommand|DeclareRobustCommand)(?![A-Za-z@])/g;
  for (const match of executableTexMask(source).matchAll(pattern)) {
    let cursor = skipSpaceAndComments(source, match.index + match[0].length);
    let macro = null;
    if (source[cursor] === "{") {
      const group = balancedGroup(source, cursor);
      const name = group?.value.trim().match(/^\\([A-Za-z@]+|.)$/)?.[1];
      if (group && name) {
        macro = { name, end: group.end };
        cursor = group.end;
      }
    } else {
      macro = controlSequence(source, cursor);
      if (macro) cursor = macro.end;
    }
    if (!macro) continue;
    const optionalArguments = [];
    cursor = skipSpaceAndComments(source, cursor);
    while (source[cursor] === "[") {
      const optional = balancedGroup(source, cursor, "[", "]");
      if (!optional) break;
      optionalArguments.push(optional.value);
      cursor = skipSpaceAndComments(source, optional.end);
    }
    const body = balancedGroup(source, cursor);
    if (!body) continue;
    const command = match[1];
    const key = JSON.stringify([command, macro.name, optionalArguments, body.value.trim()]);
    definitions.push({
      start: match.index,
      end: body.end,
      command,
      name: macro.name,
      optionalArguments,
      body: body.value,
      key,
      text: source.slice(match.index, body.end)
    });
  }
  return definitions;
}

function lyxPreambleRange(candidateLyx) {
  const begin = candidateLyx.indexOf("\\begin_preamble");
  const end = candidateLyx.indexOf("\\end_preamble", begin + 1);
  if (begin < 0 || end < 0) return null;
  const markerEnd = candidateLyx.indexOf("\n", begin);
  const contentStart = markerEnd < 0 || markerEnd > end ? begin + "\\begin_preamble".length : markerEnd + 1;
  return { begin, contentStart, end, content: candidateLyx.slice(contentStart, end) };
}

function restoreExplicitPackages({ sourceTex, candidateLyx }) {
  const sourcePackages = packageCalls(preamble(sourceTex));
  const restorableSourcePackages = sourcePackages.filter((call) => !call.optionalArguments.length);
  if (!restorableSourcePackages.length) return { lyx: candidateLyx, normalizations: [], blockedReasons: [] };

  const nativeRepresented = new Set(
    [...candidateLyx.matchAll(/^\\use_package\s+([^\s]+)\s+([12])\s*$/gm)]
      .map((match) => match[1])
  );

  const range = lyxPreambleRange(candidateLyx);
  if (!range) {
    if (restorableSourcePackages.every((call) => call.packages.every((name) => nativeRepresented.has(name)))) {
      return { lyx: candidateLyx, normalizations: [], blockedReasons: [] };
    }
    return {
      lyx: candidateLyx,
      normalizations: [],
      blockedReasons: ["LyX 候选缺少可识别的 preamble，无法恢复显式宏包顺序。"]
    };
  }

  const { contentStart, end, content: candidatePreamble } = range;
  const candidatePackages = packageCalls(candidatePreamble);
  const represented = new Set(candidatePackages.flatMap((call) => call.packages));
  const insertions = new Map();
  const restored = [];

  for (let sourceIndex = 0; sourceIndex < sourcePackages.length; sourceIndex += 1) {
    const sourceCall = sourcePackages[sourceIndex];
    if (sourceCall.optionalArguments.length) continue;
    const missing = sourceCall.packages.filter((name) => !represented.has(name));
    if (!missing.length) continue;

    let anchor = null;
    for (let later = sourceIndex; later < sourcePackages.length && anchor === null; later += 1) {
      const laterNames = new Set(sourcePackages[later].packages);
      const match = candidatePackages.find((call) => call.packages.some((name) => laterNames.has(name)));
      if (match) anchor = match.start;
    }
    if (anchor === null) {
      for (let earlier = sourceIndex - 1; earlier >= 0 && anchor === null; earlier -= 1) {
        const earlierNames = new Set(sourcePackages[earlier].packages);
        const matches = candidatePackages.filter((call) => call.packages.some((name) => earlierNames.has(name)));
        if (matches.length) anchor = matches.at(-1).end;
      }
    }
    if (anchor === null) anchor = 0;

    const declaration = `\\${sourceCall.command}{${missing.join(",")}}`;
    const group = insertions.get(anchor) || [];
    group.push(declaration);
    insertions.set(anchor, group);
    missing.forEach((name) => represented.add(name));
    restored.push(...missing);
  }

  if (!restored.length) return { lyx: candidateLyx, normalizations: [], blockedReasons: [] };
  let repairedPreamble = candidatePreamble;
  for (const [offset, declarations] of [...insertions.entries()].sort((left, right) => right[0] - left[0])) {
    const before = repairedPreamble.slice(0, offset);
    const after = repairedPreamble.slice(offset);
    const prefix = before && !before.endsWith("\n") ? "\n" : "";
    const suffix = after && !after.startsWith("\n") ? "\n" : "";
    repairedPreamble = `${before}${prefix}${declarations.join("\n")}${suffix}${after}`;
  }
  if (repairedPreamble && !repairedPreamble.endsWith("\n")) repairedPreamble += "\n";
  return {
    lyx: `${candidateLyx.slice(0, contentStart)}${repairedPreamble}${candidateLyx.slice(end)}`,
    normalizations: [{
      code: "restore-explicit-packages",
      message: "已恢复 tex2lyx 从 preamble 提走的显式宏包声明及其相对顺序。",
      packages: restored
    }],
    blockedReasons: []
  };
}

export function normalizeGeneratedLyxPreamble({ sourceTex, candidateLyx, roundTripTex, rawRoundTripTex = "" }) {
  const range = lyxPreambleRange(candidateLyx);
  if (!range) return { lyx: candidateLyx, normalizations: [], blockedReasons: [] };
  const sourceDefinitions = commandDefinitions(preamble(sourceTex));
  const roundTripDefinitions = commandDefinitions(preamble(roundTripTex));
  const candidateDefinitions = commandDefinitions(range.content);
  const sourceCounts = new Map();
  const roundTripCounts = new Map();
  for (const definition of sourceDefinitions) sourceCounts.set(definition.key, (sourceCounts.get(definition.key) || 0) + 1);
  for (const definition of roundTripDefinitions) roundTripCounts.set(definition.key, (roundTripCounts.get(definition.key) || 0) + 1);

  const removals = [];
  const names = [];
  // The native ORCID inset re-emits its guarded hook before the user preamble.
  // Comments can precede the imported hook. Leave user hooks after executable
  // code in place, since reordering them could change hook behavior.
  const classPreamble = /^%+[ \t]+Textclass specific LaTeX commands\.[ \t]*\r?\n([\s\S]*?)^%+[ \t]+User specified LaTeX commands\./m
    .exec(preamble(rawRoundTripTex))?.[1];
  const countOrcidHooks = (tex) => preamble(tex).split(/\r?\n/).filter((line) => line.trim() === REVTEX_ORCID_HOOK).length;
  const hookStart = /^(?:[ \t]*(?:%[^\r\n]*)?\r?\n)*/.exec(range.content)[0].length;
  if (/^\\textclass revtex4-2\r?$/m.test(candidateLyx)
    && /^\\begin_inset Flex ORCID\r?$/m.test(candidateLyx)
    && range.content.slice(hookStart).split(/\r?\n/, 1)[0] === REVTEX_ORCID_HOOK
    && classPreamble?.split(/\r?\n/).some((line) => line === REVTEX_ORCID_HOOK)
    && countOrcidHooks(roundTripTex) === countOrcidHooks(sourceTex) + 1
    && countOrcidHooks(sourceTex) > 0) {
    removals.push({ start: hookStart, end: hookStart + REVTEX_ORCID_HOOK.length });
    names.push("AddToHook (ORCID)");
  }
  for (const [key, sourceCount] of sourceCounts) {
    const excess = (roundTripCounts.get(key) || 0) - sourceCount;
    if (excess <= 0) continue;
    const candidates = candidateDefinitions.filter((definition) => definition.key === key).slice(0, excess);
    for (const definition of candidates) {
      removals.push(definition);
      names.push(definition.name);
    }
  }
  if (!removals.length) return { lyx: candidateLyx, normalizations: [], blockedReasons: [] };

  let repairedPreamble = range.content;
  for (const definition of removals.sort((left, right) => right.start - left.start)) {
    const lineStart = repairedPreamble.lastIndexOf("\n", definition.start - 1) + 1;
    const nextNewline = repairedPreamble.indexOf("\n", definition.end);
    const lineEnd = nextNewline < 0 ? repairedPreamble.length : nextNewline;
    const standalone = !repairedPreamble.slice(lineStart, definition.start).trim()
      && !repairedPreamble.slice(definition.end, lineEnd).trim();
    const start = standalone ? lineStart : definition.start;
    const end = standalone ? (nextNewline < 0 ? lineEnd : lineEnd + 1) : definition.end;
    repairedPreamble = `${repairedPreamble.slice(0, start)}${repairedPreamble.slice(end)}`;
  }
  return {
    lyx: `${candidateLyx.slice(0, range.contentStart)}${repairedPreamble}${candidateLyx.slice(range.end)}`,
    normalizations: [{
      code: "remove-textclass-duplicate-commands",
      message: "已删除 textclass 与用户 preamble 生成的完全相同宏定义副本。",
      commands: names
    }],
    blockedReasons: []
  };
}

export function normalizeImportedLyxPreamble({ sourceTex, candidateLyx }) {
  const packageRepair = restoreExplicitPackages({ sourceTex, candidateLyx });
  if (packageRepair.blockedReasons.length) return packageRepair;
  let repairedLyx = packageRepair.lyx;
  const normalizations = [...packageRepair.normalizations];
  const originalListingSettings = commandCalls(preamble(sourceTex), "lstset");
  const affected = originalListingSettings.filter((call) => /\\color(?![A-Za-z@])/.test(call.argument));
  if (!affected.length) return { lyx: repairedLyx, normalizations, blockedReasons: [] };

  const begin = repairedLyx.indexOf("\\begin_preamble");
  const end = repairedLyx.indexOf("\\end_preamble", begin + 1);
  if (begin < 0 || end < 0) {
    return {
      lyx: repairedLyx,
      normalizations,
      blockedReasons: ["LyX 候选缺少可识别的 preamble，无法恢复 listings 颜色设置。"]
    };
  }

  const lyxPreamble = repairedLyx.slice(begin, end);
  const generatedSettings = commandCalls(lyxPreamble, "lstset");
  if (generatedSettings.length !== originalListingSettings.length) {
    return {
      lyx: repairedLyx,
      normalizations,
      blockedReasons: ["tex2lyx 改变了 \\lstset 数量，无法安全匹配并恢复颜色设置。"]
    };
  }
  if (hasExplicitDocumentFontColor(sourceTex)) {
    return {
      lyx: repairedLyx,
      normalizations,
      blockedReasons: ["原始 TeX 同时包含全文字体色和 listings 局部颜色，需要人工调和。"]
    };
  }

  let repairedPreamble = lyxPreamble;
  for (let index = generatedSettings.length - 1; index >= 0; index -= 1) {
    if (!/\\color(?![A-Za-z@])/.test(originalListingSettings[index].argument)) continue;
    const generated = generatedSettings[index];
    repairedPreamble = `${repairedPreamble.slice(0, generated.start)}${originalListingSettings[index].text}${repairedPreamble.slice(generated.end)}`;
  }
  const colorPackage = commandCalls(preamble(sourceTex), "usepackage")
    .find((call) => call.argument.split(",").map((item) => item.trim()).some((item) => item === "xcolor" || item === "color"));
  const lyxPackages = commandCalls(repairedPreamble, "usepackage")
    .flatMap((call) => call.argument.split(",").map((item) => item.trim()));
  if (colorPackage && !lyxPackages.some((item) => item === "xcolor" || item === "color")) {
    const markerEnd = repairedPreamble.indexOf("\n", repairedPreamble.indexOf("\\begin_preamble"));
    repairedPreamble = `${repairedPreamble.slice(0, markerEnd + 1)}${colorPackage.text}\n${repairedPreamble.slice(markerEnd + 1)}`;
    normalizations.push({
      code: "restore-listings-color-package",
      message: "已恢复 tex2lyx 随局部颜色移除的颜色宏包声明。"
    });
  }
  repairedLyx = `${repairedLyx.slice(0, begin)}${repairedPreamble}${repairedLyx.slice(end)}`;
  const fontColorMatch = repairedLyx.match(/^\\fontcolor\s+([^\r\n]+)$/m);
  if (!fontColorMatch || fontColorMatch[1].trim() === "none") {
    return {
      lyx: repairedLyx,
      normalizations,
      blockedReasons: ["检测到 listings 颜色导入异常，但 LyX 候选没有对应的全文字体色标记。"]
    };
  }
  repairedLyx = repairedLyx.replace(/^\\fontcolor\s+[^\r\n]+$/m, "\\fontcolor none");
  return {
    lyx: repairedLyx,
    normalizations: [...normalizations, {
      code: "restore-listings-color",
      message: "已恢复 tex2lyx 从 \\lstset 中移出的局部颜色，并撤销误设的全文字体色。",
      count: affected.length,
      previousFontColor: fontColorMatch[1].trim()
    }],
    blockedReasons: []
  };
}

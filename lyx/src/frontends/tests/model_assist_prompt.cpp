// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include "../qt/ModelAssistPrompt.h"

using lyx::frontend::modelAssistPlacement;
using lyx::frontend::modelAssistUserPrompt;

int main()
{
	auto const parse = [](QString const & json) {
		return QJsonDocument::fromJson(json.toUtf8()).object();
	};
	QString const before = QStringLiteral("the ");
	QString const after = QStringLiteral(" contributes mainly to ...");
	QString const mid = modelAssistPlacement(before, after, false, false, true, true);
	if (parse(mid)["start"] != "mid-sentence" || parse(mid)["before"] != before
	    || parse(mid)["after"] != after)
		return 1;
	QString const start = modelAssistPlacement({}, after, true, false, true, true);
	if (parse(start)["start"] != "paragraph start" || parse(start).contains("before"))
		return 2;
	for (QString const & prefix : {QStringLiteral("Fig. "), QStringLiteral("结束。")}) {
		QString const edge = modelAssistPlacement(prefix, {}, false, true, false, false);
		if (parse(edge)["start"] != "possible sentence start" || !parse(edge)["endsParagraph"].toBool())
			return 3;
	}
	QString const hidden = modelAssistPlacement(before, after, false, false, false, false);
	if (parse(hidden)["start"] != "mid-sentence" || parse(hidden).contains("before")
	    || parse(hidden).contains("after"))
		return 4;
	QString const section = modelAssistPlacement(before, after, false, false, true, false);
	if (parse(section)["before"] != before || parse(section).contains("after"))
		return 5;
	QString const readable = QStringLiteral("耗散 %1 \\alpha");
	QString const chunk = QStringLiteral("耗散 [[LYX_X_INSET_1]]");
	QString const map = QStringLiteral("[{\"object\":\"\\\\alpha\"}]");
	for (QString const & action : {QStringLiteral("Translate"), QStringLiteral("Refine"),
	                            QStringLiteral("Translate\nValidation failed: %3")}) {
		QString const prompt = modelAssistUserPrompt(action, mid, readable, chunk, map);
		if (!prompt.startsWith(action) || prompt.count(mid) != 1 || !prompt.contains(readable)
		    || !prompt.contains(chunk) || !prompt.contains(map)
		    || !prompt.contains("lowercase mid-sentence") || !prompt.contains("names, acronyms, units and symbols")
		    || !prompt.contains("capitalization") || !prompt.contains("{\"translation\":\"...\"}"))
			return 6;
	}
	return 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

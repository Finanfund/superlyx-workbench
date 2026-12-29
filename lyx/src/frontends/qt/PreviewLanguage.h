// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.
#ifndef LYX_PREVIEW_LANGUAGE_H
#define LYX_PREVIEW_LANGUAGE_H

#include <QRegularExpression>
#include <QString>

namespace lyx { namespace frontend {

struct PreviewLanguage {
	bool hasChinese = false;
	bool needsXeLaTeX = false;
};

// Fast editor-side check of the current TeX snapshot. Workbench checks the
// frozen source (including child files) again before compilation or transfer.
inline PreviewLanguage previewLanguage(QByteArray const & source)
{
	static QRegularExpression const han(QStringLiteral(
		R"([\p{Han}\x{3000}-\x{303F}\x{FE30}-\x{FE4F}\x{FF01}-\x{FF60}\x{FFE0}-\x{FFE6}])"));
	static QRegularExpression const unicode(QStringLiteral(R"([^\x00-\x7F])"));
	static QRegularExpression const tokens(QStringLiteral(
		R"(%[^\r\n]*|\\(?:begin\s*\{(comment|verbatim\*?|lstlisting|minted)\}|end\s*\{document\}|verb\*?(?=[^a-zA-Z\s])|[a-zA-Z@]+|[^\r\n]))"));
	QString const text = QString::fromUtf8(source);
	if (!unicode.match(text).hasMatch())
		return {};
	QString active;
	active.reserve(text.size());
	qsizetype start = 0;
	int skipped = 0;
	for (qsizetype pos = 0; pos < text.size();) {
		// QString::fromUtf8 already produced valid UTF-16. Checking the entire
		// document again at each command makes a long article quadratic.
		auto const match = tokens.match(text, pos, QRegularExpression::NormalMatch,
			QRegularExpression::DontCheckSubjectStringMatchOption);
		if (!match.hasMatch())
			break;
		pos = match.capturedEnd();
		QString const command = match.captured();
		if (skipped) {
			if (command.startsWith(QStringLiteral("\\if")))
				++skipped;
			if (command == QStringLiteral("\\fi")
			    || (skipped == 1 && command == QStringLiteral("\\else")))
				--skipped;
			if (!skipped)
				start = pos;
			continue;
		}
		if ((command.startsWith(QStringLiteral("\\end")) && command.endsWith('}'))
		    || command == QStringLiteral("\\endinput")) {
			active += QStringView(text).mid(start, match.capturedStart() - start);
			start = text.size();
			break;
		}
		if (match.capturedStart(1) >= 0) {
			QString const env = match.captured(1);
			QString const end = QStringLiteral("\\end{") + env + '}';
			qsizetype const at = text.indexOf(end, pos);
			if (at < 0)
				continue;
			pos = at + end.size();
			if (env != QStringLiteral("comment"))
				continue;
		} else if ((command == QStringLiteral("\\verb") || command == QStringLiteral("\\verb*"))
		           && pos < text.size()) {
			auto const at = text.indexOf(text.at(pos), pos + 1);
			if (at >= 0)
				pos = at + 1;
			continue;
		} else if (command == QStringLiteral("\\iffalse")) {
			skipped = 1;
		} else if (!command.startsWith('%')) {
			continue;
		}
		active += QStringView(text).mid(start, match.capturedStart() - start);
		start = pos;
	}
	if (!skipped)
		active += QStringView(text).mid(start);
	return { han.match(active).hasMatch(), unicode.match(active).hasMatch() };
}

} } // namespace lyx::frontend
#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

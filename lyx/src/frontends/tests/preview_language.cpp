// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include "../qt/PreviewLanguage.h"

using lyx::frontend::previewLanguage;

int main()
{
	auto const comments = previewLanguage(R"(% 批注
\begin{document}
English text.% 中文
Line\\% 忽略
\begin{comment}中文\end{comment}
\iffalse 草稿\iftrue 隐藏\fi\else English\fi
\end{document}中文)");
	if (comments.hasChinese || comments.needsXeLaTeX)
		return 1;
	for (auto const * input : {R"(50\%中文)", R"(\verb|%中文|)",
	     R"(\begin{verbatim}%中文\end{verbatim})", R"(\caption{图注})",
	     R"(\footnote{𠮷})", "English，", R"(\iffalse English\else 中文\fi)"}) {
		auto const flags = previewLanguage(input);
		if (!flags.hasChinese || !flags.needsXeLaTeX)
			return 2;
	}
	auto const accent = previewLanguage("Café");
	if (accent.hasChinese || !accent.needsXeLaTeX)
		return 3;
	return 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

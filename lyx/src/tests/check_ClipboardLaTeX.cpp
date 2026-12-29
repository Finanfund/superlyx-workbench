/** Clipboard format detection regressions. Licence: see COPYING. */
#include "ClipboardLaTeX.h"
#include <iostream>
#include <string>
#include <vector>

int main()
{
	std::vector<std::string> const code = {
		R"(A \textbf{bold} sentence with $x_\star^{0.8}$.)",
		R"(\cite{Wevers2026})", R"(\citet[see][p. 2]{paper})",
		R"(\frac{a}{b}+\alpha_1)", R"(\alpha+1)", R"(\sqrt{x^2+y^2})",
		R"(\[\frac{a}{b}\])", R"(\(x_{\rm long}\))", "$x^2$", "$$1+2$$",
		R"(\begin{equation}\begin{aligned}x&=1\\y&=2\end{aligned}\end{equation})",
		R"(\be\begin{aligned}x&=1\\y&=2\end{aligned}\ee)",
		R"(\section{Results}\label{sec:results})", R"(\unknownmacro{keep this})",
		R"(50\% \& \$5)", R"(\LaTeX{})", R"(\TeX)",
		"\\textbf{中文}\n$x=1$", "\\textbf{value} % unmatched { ignored\n"
	};
	std::vector<std::string> const literal = {
		"Normal English and 中文", "C:\\example\\paper.tex", "Cost $5",
		R"(\\server\share\paper.tex)",
		R"(The UNC path is \\server\share)",
		"$20 and $30", "price 50% off", "x_y", "{ordinary prose}",
		R"(\textbf{broken)", R"(\textbf{too many}})", "$x", "$$x$",
		R"(\[x\))", R"(\(x)", R"(\end{equation})",
		R"(\begin{align}x=1\end{equation})", R"(\begin{equation}x=1)",
		R"(\begin{verbatim}$ \unknown {\end{verbatim})",
		R"(\textbf{valid} $unfinished)", "trailing \\", "", "\\foo",
		R"(\verb|\be x\ee|)", R"(\newcommand{\myx}{x}$\myx$)", R"(\input{private-file})"
	};
	int failed = 0;
	for (auto const & text : code) {
		if (!lyx::inspectClipboardLaTeX(text).complete) {
			std::cerr << "Not recognized: " << text << '\n';
			++failed;
		}
	}
	for (auto const & text : literal) {
		if (lyx::inspectClipboardLaTeX(text).complete) {
			std::cerr << "Incorrect automatic conversion: " << text << '\n';
			++failed;
		}
	}
	if (!lyx::inspectClipboardLaTeX(std::string(R"(\documentclass{article}\begin{document}hello\end{document})")).document)
		++failed;
	if (!lyx::inspectClipboardLaTeX(std::u32string(U"\\textbf{中文} $x_1$")).complete)
		++failed;
	if (lyx::inspectClipboardLaTeX(std::string(2 * 1024 * 1024 + 1, '$')).complete)
		++failed;
	std::string const aliases = R"(\newcommand{\be}{\begin{equation}}\newcommand{\ee}{\end{equation}})";
	std::string const formula = R"(\be\begin{aligned}x&=1\\y&=2\end{aligned}\ee)";
	if (lyx::expandClipboardEquationAliases(formula, aliases)
	    != R"(\begin{equation}\begin{aligned}x&=1\\y&=2\end{aligned}\end{equation})") ++failed;
	if (lyx::expandClipboardEquationAliases(formula, aliases + R"(\renewcommand{\be}{wrong})") != formula) ++failed;
	if (lyx::expandClipboardEquationAliases(std::string("%\\be\\ee\n\\be x\\ee"), aliases)
	    != "%\\be\\ee\n\\begin{equation} x\\end{equation}") ++failed;
	if (lyx::inspectClipboardLaTeX(formula + " and $y$").mathFragments != 2) ++failed;
	if (lyx::inspectClipboardLaTeX(std::string(R"(\[x+\frac{a}{b}\])")).mathFragments != 1) ++failed;
	if (lyx::clipboardMathFragment(std::string(R"(The value \frac{a}{b})"))) ++failed;
	if (lyx::clipboardMathFragment(std::string(R"(\textbf{bold})"))) ++failed;
	if (lyx::clipboardMathFragment(std::string("C:\\alpha\\file"))) ++failed;
	if (lyx::clipboardMathFragment(std::u32string(U"中文 \\frac{a}{b}"))) ++failed;
	std::cout << code.size() + literal.size() + 12 << " detection and alias cases, " << failed << " failures\n";
	return failed ? 1 : 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

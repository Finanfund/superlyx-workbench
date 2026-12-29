// -*- C++ -*-
/** LaTeX clipboard detection, without interpreting ordinary prose or paths.
 *  Licence details can be found in the file COPYING.
 */
#ifndef LYX_CLIPBOARD_LATEX_H
#define LYX_CLIPBOARD_LATEX_H

#include <string>
#include <vector>
#include <algorithm>

namespace lyx {

// A bare formula must contain a known math command and no prose/structural
// commands. Ordinary variables, prices, paths and programming identifiers do
// not become formulas merely because they contain punctuation.
template <class Char>
bool clipboardMathFragment(std::basic_string<Char> const & text)
{
	bool mathematical = false;
	int depth = 0;
	for (std::size_t i = 0; i < text.size(); ++i) {
		Char const c = text[i];
		if (c == '{') { ++depth; continue; }
		if (c == '}') { --depth; continue; }
		if (c == '\\') {
			std::string command;
			while (i + 1 < text.size() && ((text[i + 1] >= 'a' && text[i + 1] <= 'z')
			    || (text[i + 1] >= 'A' && text[i + 1] <= 'Z')))
				command += static_cast<char>(text[++i]);
			if (command.empty())
				return false;
			std::string const commands = " frac dfrac tfrac sqrt sum prod int iint oint lim sin cos tan log ln exp "
				"alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu "
				"xi pi rho varrho sigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi "
				"Sigma Upsilon Phi Psi Omega partial nabla infty le leq ge geq neq approx sim times cdot "
				"vec hat bar dot ddot overline underline binom dbinom tbinom mathrm mathbf mathcal mathbb ";
			if (commands.find(" " + command + " ") != std::string::npos)
				mathematical = true;
			else if (depth == 0 && command != "left" && command != "right" && command != "text")
				return false;
			continue;
		}
		if (depth > 0)
			continue;
		if (c > 127 && !(c >= 0x370 && c <= 0x3ff))
			return false;
		if (c == '$' || c == '%' || c == '&' || c == '#' || c == ':' || c == ';' || c == '\n')
			return false;
		if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
			if (i + 1 < text.size() && ((text[i + 1] >= 'a' && text[i + 1] <= 'z')
			    || (text[i + 1] >= 'A' && text[i + 1] <= 'Z')))
				return false;
		}
	}
	return mathematical && depth == 0;
}

struct ClipboardLaTeX {
	bool recognized = false;
	bool complete = false;
	bool document = false;
	int mathFragments = 0;
	bool bareMath = false;
};

// Deliberately conservative: a failed/incomplete detection must leave the
// original clipboard text alone. No converter or document writes happen here.
template <class Char>
ClipboardLaTeX inspectClipboardLaTeX(std::basic_string<Char> const & text)
{
	ClipboardLaTeX result;
	if (text.empty() || text.size() > 2 * 1024 * 1024)
		return result;
	if (text.size() > 2 && text[0] == '\\' && text[1] == '\\'
	    && text[2] != '\n' && text[2] != '\r' && text[2] != '[')
		return result; // UNC paths, not an assumed LaTeX line break.
	auto letter = [](Char c) {
		return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '@';
	};
	auto space = [](Char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r'; };
	std::vector<std::string> environments;
	auto mathEnvironment = [](std::string const & e) {
		return e == "equation" || e == "equation*" || e == "align" || e == "align*"
			|| e == "gather" || e == "gather*" || e == "multline" || e == "multline*"
			|| e == "eqnarray" || e == "eqnarray*" || e == "displaymath" || e == "math";
	};
	int braces = 0;
	char math = 0;
	std::size_t mathStart = 0;
	for (std::size_t i = 0; i < text.size(); ++i) {
		Char c = text[i];
		if (c == '%') {
			while (i < text.size() && text[i] != '\n')
				++i;
			continue;
		}
		if (c == '\\') {
			if (++i == text.size())
				return result;
			c = text[i];
			if (c == '(' || c == '[') {
				if (math)
					return result;
				math = c == '(' ? ')' : ']';
				++result.mathFragments;
				result.recognized = true;
				continue;
			}
			if (c == ')' || c == ']') {
				if (math != c)
					return result;
				math = 0;
				continue;
			}
			if (!letter(c)) {
				if (c == '%' || c == '&' || c == '_' || c == '#' || c == '$'
				    || c == '{' || c == '}')
					result.recognized = true;
				continue;
			}
			std::string command;
			while (i < text.size() && letter(text[i]))
				command += static_cast<char>(text[i++]);
			std::size_t argument = i;
			// Definitions/file inclusion/verbatim can change how later tokens
			// are read. Automatic paste must not speculate about their meaning.
			if (command == "verb" || command == "def" || command == "gdef"
			    || command == "edef" || command == "xdef" || command == "catcode"
			    || command == "newcommand" || command == "renewcommand"
			    || command == "providecommand" || command == "newenvironment"
			    || command == "renewenvironment" || command == "input" || command == "include") {
				result.recognized = true;
				return result;
			}
			if (argument < text.size() && text[argument] == '*')
				++argument;
			while (argument < text.size() && space(text[argument]))
				++argument;
			if (argument < text.size() && (text[argument] == '{' || text[argument] == '['))
				result.recognized = true;
			if (command == "LaTeX" || command == "TeX" || command == "ldots"
			    || command == "textbackslash" || command == "textasciitilde"
			    || command == "textasciicircum")
				result.recognized = true;
			if (command == "documentclass")
				result.document = true;
			if (command == "be" || command == "ee") {
				result.recognized = true;
				if (command == "be") {
					if (std::none_of(environments.begin(), environments.end(), mathEnvironment))
						++result.mathFragments;
					environments.push_back("equation");
				} else if (environments.empty() || environments.back() != "equation")
					return result;
				else
					environments.pop_back();
			}
			if (command == "begin" || command == "end") {
				if (argument == text.size() || text[argument++] != '{')
					return result;
				std::string environment;
				while (argument < text.size() && text[argument] != '}') {
					Char e = text[argument++];
					if (!letter(e) && e != '*')
						return result;
					environment += static_cast<char>(e);
				}
				if (environment.empty() || argument == text.size())
					return result;
				if (command == "begin") {
					if (mathEnvironment(environment)
					    && std::none_of(environments.begin(), environments.end(), mathEnvironment))
						++result.mathFragments;
					environments.push_back(environment);
				} else if (environments.empty() || environments.back() != environment)
					return result;
				else
					environments.pop_back();
				if (environment == "document")
					result.document = true;
				// Verbatim may contain deliberately unbalanced TeX characters.
				// Let explicit Paste from LaTeX handle it instead of guessing.
				if (environment == "verbatim" || environment == "lstlisting"
				    || environment == "minted")
					return result;
				i = argument;
			} else
				--i;
			continue;
		}
		if (c == '{')
			++braces;
		else if (c == '}' && --braces < 0)
			return result;
		else if (c == '$') {
			bool const display = i + 1 < text.size() && text[i + 1] == '$';
			char const delimiter = display ? 'D' : '$';
			if (!math) {
				math = delimiter;
				++result.mathFragments;
				mathStart = i + (display ? 2 : 1);
			} else if (math == delimiter) {
				if (i == mathStart)
					return result;
				// Avoid treating "$20 and $30" as a formula.
				bool digit = text[mathStart] >= '0' && text[mathStart] <= '9';
				bool wordAfterSpace = false;
				for (std::size_t p = mathStart + 1; p < i; ++p)
					wordAfterSpace |= space(text[p - 1]) && letter(text[p]);
				if (digit && wordAfterSpace)
					return result;
				math = 0;
				result.recognized = true;
			} else
				return result;
			if (display)
				++i;
		}
	}
	result.bareMath = result.mathFragments == 0 && clipboardMathFragment(text);
	if (result.bareMath) {
		result.recognized = true;
		result.mathFragments = 1;
	}
	result.complete = result.recognized && braces == 0 && math == 0 && environments.empty();
	return result;
}


// Expand only the unambiguous equation aliases declared once in the destination
// preamble. Never infer an arbitrary macro's expansion or rewrite its definition.
template <class Char>
std::basic_string<Char> expandClipboardEquationAliases(
	std::basic_string<Char> const & text, std::basic_string<Char> const & preamble)
{
	std::string compact;
	for (std::size_t i = 0; i < preamble.size(); ++i) {
		if (preamble[i] == '%' && (i == 0 || preamble[i - 1] != '\\')) {
			while (i < preamble.size() && preamble[i] != '\n')
				++i;
		} else if (preamble[i] != ' ' && preamble[i] != '\t'
		    && preamble[i] != '\r' && preamble[i] != '\n')
			compact += preamble[i] <= 127 ? static_cast<char>(preamble[i]) : '?';
	}
	auto unique = [&](std::string const & name, std::string const & expansion) {
		std::string const braced = "\\newcommand{\\" + name + "}{" + expansion + "}";
		std::string const unbraced = "\\newcommand\\" + name + "{" + expansion + "}";
		std::string const token = "\\" + name;
		std::size_t count = 0;
		for (std::size_t i = 0; (i = compact.find(token, i)) != std::string::npos; i += token.size()) {
			std::size_t const p = i + token.size();
			if (p == compact.size() || !((compact[p] >= 'a' && compact[p] <= 'z')
			    || (compact[p] >= 'A' && compact[p] <= 'Z') || compact[p] == '@'))
				++count;
		}
		return count == 1 && (compact.find(braced) != std::string::npos
			|| compact.find(unbraced) != std::string::npos);
	};
	if (!unique("be", "\\begin{equation}") || !unique("ee", "\\end{equation}"))
		return text;
	std::basic_string<Char> result;
	for (std::size_t i = 0; i < text.size(); ++i) {
		if (text[i] == '%') {
			while (i < text.size() && text[i] != '\n')
				result += text[i++];
			if (i < text.size())
				result += text[i];
			continue;
		}
		if (text[i] != '\\' || i + 1 == text.size()) {
			result += text[i];
			continue;
		}
		std::size_t const start = i++;
		std::string command;
		while (i < text.size() && ((text[i] >= 'a' && text[i] <= 'z')
		    || (text[i] >= 'A' && text[i] <= 'Z') || text[i] == '@'))
			command += static_cast<char>(text[i++]);
		if (command == "be" || command == "ee") {
			std::string const replacement = command == "be" ? "\\begin{equation}" : "\\end{equation}";
			result.append(replacement.begin(), replacement.end());
			--i;
		} else if (command.empty())
			result.append(text, start, 2); // Escaped backslash/percent/etc.
		else {
			result.append(text, start, i - start);
			--i;
		}
	}
	return result;
}

} // namespace lyx
#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

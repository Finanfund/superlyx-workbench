// This file is part of LyX, the document processor. Licence: GPLv2 or later.
#include <config.h>

#include "CommentConversion.h"
#include "InsetCitation.h"
#include "InsetLabel.h"
#include "InsetNote.h"
#include "InsetRef.h"
#include "InsetSpace.h"

#include "Buffer.h"
#include "BufferParams.h"
#include "Font.h"
#include "InsetList.h"
#include "ParagraphList.h"
#include "mathed/InsetMathHull.h"
#include "mathed/MathAtom.h"
#include "mathed/MathParser.h"

#include <QByteArray>
#include <iterator>
#include <memory>
#include <string>
#include <vector>

using namespace std;

namespace lyx {
namespace {

size_t const missing = string::npos;

// Delimiters in escaped control symbols never open a group or end math.
size_t groupEnd(string const & s, size_t pos, char left, char right)
{
	if (pos >= s.size() || s[pos] != left)
		return missing;
	int depth = 1;
	for (++pos; pos < s.size(); ++pos) {
		if (s[pos] == '\\')
			++pos;
		else if (s[pos] == left)
			++depth;
		else if (s[pos] == right && !--depth)
			return pos + 1;
	}
	return missing;
}

// Only group lines belonging to a supported math environment. In particular,
// never feed an arbitrary commented-out document or preamble to tex2lyx.
string mathClosing(string const & s, size_t pos, size_t & begin)
{
	begin = pos;
	if (s[pos] == '$') {
		string const closing = s.compare(pos, 2, "$$") == 0 ? "$$" : "$";
		begin += closing.size();
		return closing;
	} else if (s.compare(pos, 2, "\\(") == 0 || s.compare(pos, 2, "\\[") == 0) {
		begin += 2;
		return s[pos + 1] == '(' ? "\\)" : "\\]";
	} else if (s.compare(pos, 7, "\\begin{") == 0) {
		auto const end = s.find('}', pos + 7);
		if (end == missing)
			return {};
		string const env = s.substr(pos + 7, end - pos - 7);
		string const name = env.substr(0, env.find('*'));
		if ((env != name && env != name + "*") ||
		    (name != "equation" && name != "align" && name != "alignat"
		     && name != "gather" && name != "multline" && name != "eqnarray"
		     && name != "flalign" && name != "displaymath" && name != "math"))
			return {};
		begin = end + 1;
		return "\\end{" + env + "}";
	}
	return {};
}

size_t mathEnd(string const & s, size_t pos)
{
	size_t begin;
	string const closing = mathClosing(s, pos, begin);
	if (closing.empty())
		return missing;

	int braces = 0;
	for (size_t i = begin; i < s.size(); ++i) {
		if (!braces && s.compare(i, closing.size(), closing) == 0) {
			if (i == begin || (closing == "$" && (s[begin] == ' '
			    || s[i - 1] == ' ' || (i + 1 < s.size() && s[i + 1] == '$'))))
				return missing;
			return i + closing.size();
		}
		if (s[i] == '\\') {
			++i;
			continue;
		}
		if (s[i] == '{')
			++braces;
		else if (s[i] == '}')
			--braces;
		if (s[i] == '%' || braces < 0 || braces > 64)
			return missing;
	}
	return missing;
}

class CommentReader {
public:
	CommentReader(Buffer & buffer, Paragraph & out) : buffer_(buffer), out_(out) {}

	bool read(string const & s, Font font, unsigned depth = 0)
	{
		if (depth > 16)
			return false;
		size_t start = 0;
		for (size_t i = 0; i < s.size();) {
			if (s[i] != '$' && s[i] != '\\' && s[i] != '~') {
				++i;
				continue;
			}
			size_t end = mathEnd(s, i);
			if (end != missing) {
				string const value = s.substr(i, end - i);
				// Never process definitions or file operations from inactive text.
				for (auto const cmd : {"\\def", "\\newcommand", "\\renewcommand",
				     "\\providecommand", "\\input", "\\include", "\\write",
				     "\\read", "\\catcode", "\\csname", "\\end_inset", "^^"})
					if (value.find(cmd) != missing)
						return false;
				// The hull constructor initializes the math symbols and catcodes;
				// a comment can contain the first formula in the document.
				auto hull = make_unique<InsetMathHull>(&buffer_);
				MathAtom atom;
				if (!mathed_parse_normal(&buffer_, atom, from_utf8(value), Parse::QUIET)
				    || !atom.nucleus() || !atom->asHullInset())
					return false;
				*hull = *atom->asHullInset();
				append(s, start, i, font);
				if (!insert(std::move(hull), font))
					return false;
			} else if (s[i] == '~' && (s.compare(i + 1, 4, "\\ref") == 0
			                          || s.compare(i + 1, 5, "\\cite") == 0
			                          || s.compare(i + 1, 6, "\\eqref") == 0)) {
				end = i + 1;
				InsetSpaceParams params;
				params.kind = InsetSpaceParams::PROTECTED;
				append(s, start, i, font);
				if (!insert(make_unique<InsetSpace>(params), font))
					return false;
			} else if (s[i] == '\\') {
				size_t cmd = i;
				if (s.compare(cmd, 10, "\\cprotect\\") == 0)
					cmd += 9;
				auto const arg = s.find_first_not_of(
					"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz", cmd + 1);
				if (arg == missing)
					break;
				if (arg == cmd + 1) {
					i = arg + 1;
					continue;
				}
				string const name = s.substr(cmd + 1, arg - cmd - 1);
				bool const style = name == "textbf" || name == "emph"
					|| name == "textit" || name == "texttt" || name == "underline";
				bool const cite = name == "cite" || name == "citep" || name == "citet"
					|| name == "citealt" || name == "citealp" || name == "citeauthor"
					|| name == "citeyear" || name == "parencite" || name == "textcite";
				if (name == "verb" || name == "lstinline" || name == "url"
				    || name == "path" || name == "newcommand" || name == "def")
					return false;
				if (!style && !cite && !InsetRef::isCompatibleCommand(name)
				    && name != "label" && name != "ensuremath") {
					i = arg;
					continue;
				}
				size_t open = arg;
				vector<docstring> options;
				while (cite && options.size() < 2 && open < s.size() && s[open] == '[') {
					size_t const next = groupEnd(s, open, '[', ']');
					if (next == missing)
						return false;
					options.push_back(from_utf8(s.substr(open + 1, next - open - 2)));
					open = next;
				}
				end = groupEnd(s, open, '{', '}');
				if (end == missing || end <= open + 2)
					return false;
				string const body = s.substr(open + 1, end - open - 2);
				append(s, start, i, font);
				if (style) {
					Font inner = font;
					if (name == "textbf") inner.fontInfo().setSeries(BOLD_SERIES);
					if (name == "emph") inner.fontInfo().setEmph(FONT_ON);
					if (name == "textit") inner.fontInfo().setShape(ITALIC_SHAPE);
					if (name == "texttt") inner.fontInfo().setFamily(TYPEWRITER_FAMILY);
					if (name == "underline") inner.fontInfo().setUnderbar(FONT_ON);
					if (!read(body, inner, depth + 1))
						return false;
				} else if (name == "ensuremath") {
					if (!read("$" + body + "$", font, depth + 1))
						return false;
				} else {
					if (body.find_first_of("\\{}\"\r\n") != missing)
						return false;
					InsetCommandParams p(cite ? CITE_CODE : name == "label"
						? LABEL_CODE : REF_CODE, name);
					p[cite ? "key" : name == "label" ? "name" : "reference"] = from_utf8(body);
					if (cite) {
						if (!options.empty()) p["after"] = options.back();
						if (options.size() == 2) p["before"] = options.front();
						if (!insert(make_unique<InsetCitation>(&buffer_, p), font))
							return false;
					} else if (name == "label") {
						if (!insert(make_unique<InsetLabel>(&buffer_, p), font))
							return false;
					} else if (!insert(make_unique<InsetRef>(&buffer_, p), font))
						return false;
				}
			} else {
				if (s[i] == '$')
					return false;
				++i;
				continue;
			}
			changed = true;
			start = i = end;
		}
		append(s, start, s.size(), font);
		return true;
	}

	bool changed = false;

private:
	void append(string const & s, size_t begin, size_t end, Font const & font)
	{
		if (end > begin)
			out_.appendString(from_utf8(s.substr(begin, end - begin)),
			                  font, Change(Change::UNCHANGED));
	}

	bool insert(unique_ptr<Inset> inset, Font const & font)
	{
		inset->setBuffer(buffer_);
		if (!out_.insertInset(out_.size(), inset.get(), font, Change(Change::UNCHANGED)))
			return false;
		inset.release();
		return true;
	}

	Buffer & buffer_;
	Paragraph & out_;
};

} // namespace

void restoreCommentElements(InsetNote & note)
{
	auto & pars = note.paragraphs();
	auto const & bp = note.buffer().params();
	// A partly restored note may contain both native and legacy paragraphs.
	// Never replace an existing inset, mixed formatting or tracked changes.
	auto const flat = [](Paragraph const & par) {
		return par.layout().name() == "Plain Layout" && par.insetList().empty()
			&& !par.isChanged() && (par.empty() || par.fontSpan(0).contains(par.size() - 1));
	};

	for (auto it = pars.begin(); it != pars.end(); ++it) {
		if (!flat(*it))
			continue;
		string value = to_utf8(it->asString());
		if (value.size() > 65536 || value.find_first_of("$\\") == missing)
			continue;
		auto next = std::next(it);
		auto const first = value.find_first_not_of(" \t");
		if (value.find("\\begin{verbatim") != missing
		    || value.find("\\begin{lstlisting") != missing
		    || value.find("\\begin{minted}") != missing)
			return;
		// Display environments span several percent-prefixed source lines.
		// Look for the terminator in each new line, not the entire prefix.
		size_t begin;
		string const closing = mathClosing(value, first, begin);
		if (!closing.empty() && closing != "$" && value.find(closing, begin) == missing) {
			auto scan = next;
			for (; scan != pars.end() && flat(*scan) && value.size() < 65536; ++scan) {
				string const line = to_utf8(scan->asString());
				value += "\n" + line;
				if (line.find(closing) != missing) {
					next = std::next(scan);
					break;
				}
			}
			if (next == std::next(it) || value.size() > 65536
			    || mathEnd(value, first) == missing)
				continue;
		}

		Paragraph recovered;
		recovered.setInsetOwner(&note);
		recovered.makeSameLayout(*it);
		CommentReader reader(note.buffer(), recovered);
		if (!reader.read(value, it->getFontSettings(bp, 0)) || !reader.changed)
			continue;

		recovered.setBeginOfBody();
		recovered.setSourceLatex(QByteArray::fromStdString(value).toHex().toStdString());
		recovered.setSourceNative("pending-v1");
		recovered.finishSourceImport(bp);
		*it = recovered;
		if (std::next(it) != next)
			pars.erase(std::next(it), next);
	}
}

} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

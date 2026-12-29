/**
 * \file LiveEditingSyntax.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#include <config.h>

#include "LiveEditingSyntax.h"

#include "SuperLyxManagedAsset.h"
#include "LayoutFile.h"
#include "ModuleList.h"
#include "insets/Inset.h"
#include "insets/InsetCommandParams.h"
#include "support/Package.h"
#include "support/qstring_helpers.h"
#include "version.h"

#include <QFileInfo>
#include <QHash>
#include <QJsonArray>
#include <QRegularExpression>
#include <QSet>
#include <QStringList>

#include <algorithm>
#include <vector>

namespace lyx {
namespace frontend {
namespace live {
namespace {

struct Token {
	QString name;
	QString argument;
	int column;
};


Token tokenAt(QString const & line, int start = 0)
{
	int first = start;
	while (first < line.size() && line.at(first).isSpace())
		++first;
	int last = first;
	while (last < line.size() && !line.at(last).isSpace())
		++last;
	return {line.mid(first, last - first), line.mid(last).trimmed(), first + 1};
}


QSet<QString> words(char const * text)
{
	QStringList const list = QString::fromLatin1(text).split(QLatin1Char(' '));
	return QSet<QString>(list.begin(), list.end());
}


enum class Section { Format, Document, HeaderStart, Header, BodyStart, Body, DocumentEnd, Done };
enum class Group { Layout, Deeper, TextInset, DataInset, FormulaInset, CommandInset,
	TabularInset, Table, Row, Cell };

struct Frame {
	Group group;
	Token opening;
	int line;
	QString close;
	QString inset;
	bool hasContent = false;
	InsetCode insetCode = NO_CODE;
	QString command;
	int rows = 0;
	int columns = 0;
	int children = 0;
};


bool isTextInset(QString const & type)
{
	// Inset variants created in factory.cpp whose content is read by Text::read.
	static auto const names = words("Argument Box Branch Caption ERT Flex Float Foot IPA "
		"IPADeco Index IndexMacro Marginal Nomenclature Note Phantom Preview Text Wrap listings script");
	return names.contains(type);
}


bool isDataInset(QString const & type)
{
	static auto const names = words("External FloatList Graphics Info Newline Newpage Quotes "
		"Separator VSpace space");
	return names.contains(type);
}


bool isCommandInset(InsetCode code)
{
	switch (code) {
	case BIBITEM_CODE: case BIBTEX_CODE: case CITE_CODE: case COUNTER_CODE:
	case HYPERLINK_CODE: case INCLUDE_CODE: case INDEX_PRINT_CODE: case LABEL_CODE:
	case LINE_CODE: case NOMENCL_PRINT_CODE: case REF_CODE: case TOC_CODE:
		return true;
	default:
		return false;
	}
}


class SyntaxCheck {
public:
	explicit SyntaxCheck(QString const & kind)
		: kind_(kind), section_(kind == QLatin1String("body") ? Section::Body : Section::Format)
	{}

	QJsonObject result() const
	{
		return {{QStringLiteral("valid"), diagnostics_.isEmpty()},
			{QStringLiteral("kind"), kind_}, {QStringLiteral("format"), LYX_FORMAT_LYX},
			{QStringLiteral("diagnostics"), diagnostics_}};
	}

	bool error(int column, char const * code, QString const & message)
	{
		return errorAt(line_, column, code, message);
	}

	void check(QString const & source);

private:
	bool errorAt(int line, int column, char const * code, QString const & message)
	{
		diagnostics_.append(QJsonObject{{QStringLiteral("line"), line},
			{QStringLiteral("column"), column}, {QStringLiteral("code"), QString::fromLatin1(code)},
			{QStringLiteral("message"), message}});
		return false;
	}

	bool expect(Token const & token, QString const & name);
	bool unexpected(Token const & token, QString const & context);
	bool noArgument(Token const & token);
	bool argumentRequired(Token const & token);
	bool checkLine(QString const & line);
	bool checkHeader(Token const & token);
	bool checkBody(QString const & line, Token const & token);
	bool checkLayout(QString const & line);
	bool checkCommandInset(Token const & token, Frame & frame);
	bool checkTable(QString const & line, Token const & token);
	bool openInset(Token const & token, bool tableCell = false);
	bool closeGroup(Token const & token);

	void push(Group group, Token const & opening, QString const & close, QString const & inset = {})
	{
		groups_.push_back({group, opening, line_, close, inset});
	}

	QString kind_;
	Section section_;
	int line_ = 1;
	bool textclass_ = false;
	bool rootLayout_ = false;
	QString headerClose_;
	QString headerOpen_;
	int headerLine_ = 0;
	int headerColumn_ = 0;
	std::vector<Frame> groups_;
	QJsonArray diagnostics_;
};


bool SyntaxCheck::expect(Token const & token, QString const & name)
{
	if (token.name != name)
		return error(token.column, "expected_marker", QStringLiteral("Expected %1.").arg(name));
	return noArgument(token);
}


bool SyntaxCheck::unexpected(Token const & token, QString const & context)
{
	return error(token.column, "unexpected_token",
		QStringLiteral("Unexpected %1 in %2.").arg(token.name, context));
}


bool SyntaxCheck::noArgument(Token const & token)
{
	return token.argument.isEmpty() || error(token.column, "unexpected_argument",
		QStringLiteral("%1 must be on a line by itself.").arg(token.name));
}


bool SyntaxCheck::argumentRequired(Token const & token)
{
	return !token.argument.isEmpty() || error(token.column, "missing_argument",
		QStringLiteral("%1 requires an argument.").arg(token.name));
}


void SyntaxCheck::check(QString const & source)
{
	QStringList const lines = source.split(QLatin1Char('\n'));
	for (QString line : lines) {
		if (line_ == 1 && line.startsWith(QChar(0xfeff)))
			line.remove(0, 1);
		if (line.endsWith(QLatin1Char('\r')))
			line.chop(1);
		int const nul = line.indexOf(QChar(0));
		if (nul >= 0) {
			error(nul + 1, "invalid_character", QStringLiteral("NUL is invalid in LyX source."));
			return;
		}
		if (!checkLine(line))
			return;
		++line_;
	}
	line_ = static_cast<int>(lines.size());
	if (!headerClose_.isEmpty()) {
		errorAt(headerLine_, headerColumn_, "unclosed_header_block",
			QStringLiteral("Expected %1 to close %2.").arg(headerClose_, headerOpen_));
		return;
	}
	if (!groups_.empty()) {
		Frame const & frame = groups_.back();
		errorAt(frame.line, frame.opening.column, "unclosed_group",
			QStringLiteral("Expected %1 to close %2.").arg(frame.close, frame.opening.name));
		return;
	}
	if (kind_ == QLatin1String("body")) {
		if (!rootLayout_)
			error(1, "missing_layout", QStringLiteral("A LyX body fragment requires a layout."));
		return;
	}
	switch (section_) {
	case Section::Header:
		expect({{}, {}, 1}, QStringLiteral("\\end_header"));
		break;
	case Section::Body:
		expect({{}, {}, 1}, QStringLiteral("\\end_body"));
		break;
	case Section::Done:
		break;
	default:
		checkLine(QStringLiteral("<end of source>"));
		break;
	}
}


bool SyntaxCheck::checkLine(QString const & line)
{
	Token const token = tokenAt(line);
	if (token.name.isEmpty())
		return true;
	if (section_ != Section::Body && token.name.startsWith(QLatin1Char('#')))
		return true;

	switch (section_) {
	case Section::Format: {
		if (token.name != QLatin1String("\\lyxformat"))
			return error(token.column, "expected_marker", QStringLiteral("Expected \\lyxformat."));
		QString const current = QString::number(LYX_FORMAT_LYX);
		if (token.argument != current)
			return error(token.column, "unsupported_format",
				QStringLiteral("Expected \\lyxformat %1 for this LyX build.").arg(current));
		section_ = Section::Document;
		return true;
	}
	case Section::Document:
		section_ = Section::HeaderStart;
		return expect(token, QStringLiteral("\\begin_document"));
	case Section::HeaderStart:
		section_ = Section::Header;
		return expect(token, QStringLiteral("\\begin_header"));
	case Section::Header:
		return checkHeader(token);
	case Section::BodyStart:
		section_ = Section::Body;
		return expect(token, QStringLiteral("\\begin_body"));
	case Section::Body:
		if (kind_ == QLatin1String("document") && groups_.empty() &&
			token.name == QLatin1String("\\end_body")) {
			if (!rootLayout_)
				return error(token.column, "missing_layout", QStringLiteral("A LyX body requires a layout."));
			section_ = Section::DocumentEnd;
			return noArgument(token);
		}
		return checkBody(line, token);
	case Section::DocumentEnd:
		section_ = Section::Done;
		return expect(token, QStringLiteral("\\end_document"));
	case Section::Done:
		return unexpected(token, QStringLiteral("the content after \\end_document"));
	}
	return false;
}


bool SyntaxCheck::checkHeader(Token const & token)
{
	static auto const rawBlocks = words("\\begin_preamble \\begin_preamble_html \\begin_metadata "
		"\\begin_local_layout \\begin_forced_local_layout \\begin_modules \\begin_removed_modules "
		"\\begin_includeonly");
	// Serialized settings from BufferParams::readToken and PDFOptions::readToken.
	static auto const settings = words("author backgroundcolor biblatex_bibstyle biblatex_citestyle "
		"biblio_options biblio_style bibtex_command bottommargin boxbgcolor bullet bulletLaTeX "
		"change_bars cite_engine cite_engine_type columnsep crossref_package customcolor "
		"default_output_format defskip docbook_mathml_prefix docbook_mathml_version docbook_table_output "
		"dynamic_quotes float_alignment float_placement font_cjk font_default_family font_math font_roman "
		"font_roman_opts font_roman_osf font_sans font_sans_opts font_sans_osf font_sc font_sf_scale "
		"font_tt_scale font_typewriter font_typewriter_opts font_typewriter_osf fontcolor fontencoding "
		"footskip graphics headheight headsep html_be_strict html_css_as_file html_latex_end html_latex_start "
		"html_math_img_scale html_math_output index_command inputencoding is_math_indent justification language "
		"language_options_babel language_options_polyglossia language_package leftmargin lineno_options "
		"listings_params maintain_unincluded_children master math_indentation math_numbering_side multibib "
		"nomencl_options notefontcolor options origin output_changes output_sync output_sync_macro papercolumns "
		"paperfontsize paperheight paperorientation paperpagestyle papersides papersize paperwidth "
		"paragraph_indentation paragraph_separation pdf_author pdf_backref pdf_bookmarks pdf_bookmarksnumbered "
		"pdf_bookmarksopen pdf_bookmarksopenlevel pdf_breaklinks pdf_colorlinks pdf_keywords pdf_pagemode "
		"pdf_pdfborder pdf_pdfusetitle pdf_quoted_options pdf_subject pdf_title postpone_fragile_content "
		"quotes_style rightmargin save_transient_properties secnumdepth spacing spellchecker_ignore suppress_date "
		"table_alt_row_colors_start table_border_color table_even_row_color table_odd_row_color tablestyle "
		"tocdepth topmargin tracking_changes use_bibtopic use_dash_ligatures use_default_options "
		"use_formatted_ref use_geometry use_hyperref use_indices use_lineno use_microtype use_minted "
		"use_non_tex_fonts use_package");
	static auto const emptySettings = words("biblatex_bibstyle biblatex_citestyle biblio_options "
		"float_alignment float_placement font_roman_opts font_sans_opts font_typewriter_opts "
		"html_latex_end html_latex_start lineno_options listings_params master multibib nomencl_options options "
		"output_sync_macro paragraph_indentation");

	if (!headerClose_.isEmpty()) {
		if (token.name.compare(headerClose_, Qt::CaseInsensitive) == 0) {
			headerClose_.clear();
			return noArgument(token);
		}
		if (headerOpen_ == QLatin1String("\\branch")) {
			if (token.name == QLatin1String("\\selected") || token.name == QLatin1String("\\filename_suffix")
				|| token.name == QLatin1String("\\color"))
				return argumentRequired(token);
			return unexpected(token, headerOpen_);
		}
		if (headerOpen_ == QLatin1String("\\index")) {
			if (token.name == QLatin1String("\\shortcut") || token.name == QLatin1String("\\color"))
				return argumentRequired(token);
			return unexpected(token, headerOpen_);
		}
		return true;
	}
	if (token.name == QLatin1String("\\end_header")) {
		if (!textclass_)
			return error(token.column, "missing_textclass", QStringLiteral("The header requires \\textclass."));
		section_ = Section::BodyStart;
		return noArgument(token);
	}
	if (token.name == QLatin1String("\\textclass")) {
		if (textclass_)
			return error(token.column, "duplicate_textclass", QStringLiteral("The header already has \\textclass."));
		textclass_ = true;
		return argumentRequired(token);
	}
	if (rawBlocks.contains(token.name) || token.name == QLatin1String("\\branch") ||
		token.name == QLatin1String("\\index")) {
		bool const raw = rawBlocks.contains(token.name);
		if (raw ? !noArgument(token) : !argumentRequired(token))
			return false;
		headerOpen_ = token.name;
		headerClose_ = QStringLiteral("\\end_") + token.name.mid(raw ? 7 : 1);
		headerLine_ = line_;
		headerColumn_ = token.column;
		return true;
	}
	QString const name = token.name.mid(1);
	if (token.name.startsWith(QLatin1Char('\\')) && settings.contains(name))
		return emptySettings.contains(name) || argumentRequired(token);
	return unexpected(token, QStringLiteral("the LyX header"));
}


bool SyntaxCheck::openInset(Token const & token, bool tableCell)
{
	if (!argumentRequired(token))
		return false;
	if (groups_.size() >= 100)
		return error(token.column, "too_many_groups", QStringLiteral("The LyX source nests too many groups."));
	Token const type = tokenAt(token.argument);
	QString const close = QStringLiteral("\\end_inset");
	if (tableCell && type.name != QLatin1String("Text"))
		return error(token.column, "invalid_table_cell", QStringLiteral("A LyX table cell requires a Text inset."));
	if (type.name == QLatin1String("CommandInset")) {
		InsetCode const code = insetCode(type.argument.toStdString());
		if (!isCommandInset(code))
			return error(token.column, "unknown_command_inset",
				QStringLiteral("Unknown CommandInset type %1.").arg(type.argument));
		push(Group::CommandInset, token, close, type.name);
		groups_.back().insetCode = code;
	} else if (isTextInset(type.name)) {
		push(Group::TextInset, token, close, type.name);
	} else if (isDataInset(type.name)) {
		push(Group::DataInset, token, close, type.name);
	} else if (type.name == QLatin1String("Formula") || type.name == QLatin1String("FormulaMacro")) {
		push(Group::FormulaInset, token, close, type.name);
		groups_.back().hasContent = !type.argument.isEmpty();
	} else if (type.name == QLatin1String("Tabular")) {
		push(Group::TabularInset, token, close, type.name);
	} else {
		return error(token.column, "unknown_inset", QStringLiteral("Unknown LyX inset type %1.").arg(type.name));
	}
	return true;
}


bool SyntaxCheck::closeGroup(Token const & token)
{
	Frame const & frame = groups_.back();
	if (!noArgument(token))
		return false;
	if (frame.group == Group::CommandInset && frame.command.isEmpty())
		return error(token.column, "missing_latex_command", QStringLiteral("CommandInset requires LatexCommand."));
	if (frame.group == Group::FormulaInset && !frame.hasContent)
		return error(token.column, "missing_formula", QStringLiteral("The formula inset has no source."));
	if ((frame.group == Group::TabularInset || frame.group == Group::Cell) && !frame.hasContent)
		return error(token.column, "missing_table_content",
			QStringLiteral("The LyX table or cell is missing its contents."));
	if ((frame.group == Group::Table && (!frame.hasContent || frame.children != frame.columns || frame.rows != 0))
	    || (frame.group == Group::Row && frame.children != frame.columns))
		return error(token.column, "invalid_table_size", QStringLiteral("The table contents do not match its declared dimensions."));
	groups_.pop_back();
	return true;
}


bool SyntaxCheck::checkBody(QString const & line, Token const & token)
{
	bool const root = groups_.empty();
	Group const current = root ? Group::Deeper : groups_.back().group;
	if (!root && token.name == groups_.back().close)
		return closeGroup(token);

	if (token.name.startsWith(QLatin1String("\\end_")) ||
		token.name == QLatin1String("\\begin_document") || token.name == QLatin1String("\\begin_body") ||
		token.name == QLatin1String("\\begin_header")) {
		if (root)
			return unexpected(token, QStringLiteral("the LyX body"));
		return error(token.column, "mismatched_marker", QStringLiteral("Expected %1 before %2.")
			.arg(groups_.back().close, token.name));
	}

	switch (current) {
	case Group::Layout:
		return checkLayout(line);
	case Group::FormulaInset:
		if (token.name == QLatin1String("\\begin_layout") || token.name == QLatin1String("\\begin_inset"))
			return unexpected(token, QStringLiteral("a formula inset"));
		groups_.back().hasContent = true;
		return true;
	case Group::CommandInset:
		return checkCommandInset(token, groups_.back());
	case Group::DataInset:
		if (!token.name.startsWith(QLatin1Char('\\')))
			return true;
		if (groups_.back().inset == QLatin1String("space") && token.name == QLatin1String("\\length"))
			return argumentRequired(token);
		return unexpected(token, QStringLiteral("the %1 inset").arg(groups_.back().inset));
	case Group::TabularInset: case Group::Table: case Group::Row: case Group::Cell:
		return checkTable(line, token);
	case Group::TextInset: case Group::Deeper:
		break;
	}

	if (token.name == QLatin1String("\\begin_layout")) {
		if (!argumentRequired(token))
			return false;
		if (groups_.size() >= 100)
			return error(token.column, "too_many_groups", QStringLiteral("The LyX source nests too many groups."));
		if (root || groups_.front().group == Group::Deeper)
			rootLayout_ = true;
		if (!root)
			groups_.back().hasContent = true;
		push(Group::Layout, token, QStringLiteral("\\end_layout"));
		return true;
	}
	if (token.name == QLatin1String("\\begin_deeper")) {
		if (!noArgument(token))
			return false;
		if (groups_.size() >= 100)
			return error(token.column, "too_many_groups", QStringLiteral("The LyX source nests too many groups."));
		push(Group::Deeper, token, QStringLiteral("\\end_deeper"));
		return true;
	}
	if (current == Group::TextInset && !groups_.back().hasContent) {
		// Parameters preceding Text::read are interpreted by the individual inset readers.
		static auto const fields = words("alignment backgroundcolor filename_suffix framecolor has_inner_box "
			"height height_special hor_pos inner_pos inline inverted lines lstparams overhang pageformat "
			"placement position range separation shadowsize sideways special status thickness use_makebox "
			"use_parbox wide width width_special");
		if (fields.contains(token.name))
			return argumentRequired(token);
	}
	return unexpected(token, QStringLiteral("the LyX body"));
}


bool SyntaxCheck::checkLayout(QString const & line)
{
	// Text::readParToken and ParagraphParameters::read.
	static auto const withArgument = words("\\IPAChar \\SpecialChar \\SpecialCharNoPassThru \\align "
		"\\bar \\change_deleted \\change_inserted \\color \\emph \\family \\lang \\leftindent \\nospellcheck "
		"\\noun \\numeric \\paragraph_spacing \\series \\shape \\size \\source_latex \\source_native "
		"\\strikeout \\uuline \\uwave \\xout");
	static auto const standalone = words("\\backslash \\change_unchanged \\indent \\indent-toggle "
		"\\noindent \\start_of_appendix \\threehyphens \\twohyphens");
	static QRegularExpression const trackedChange(QStringLiteral(R"(^-?\d+\s+-?\d+$)"));

	int backslash = line.indexOf(QLatin1Char('\\'));
	while (backslash >= 0) {
		int end = backslash + 1;
		while (end < line.size() && !line.at(end).isSpace() && line.at(end) != QLatin1Char('\\'))
			++end;
		Token const token{line.mid(backslash, end - backslash), line.mid(end).trimmed(), backslash + 1};
		if (token.name == QLatin1String("\\begin_inset"))
			return openInset(token);
		if (token.name == QLatin1String("\\end_layout"))
			return closeGroup(token);
		if (withArgument.contains(token.name)) {
			if (!argumentRequired(token))
				return false;
			if ((token.name == QLatin1String("\\change_inserted") || token.name == QLatin1String("\\change_deleted"))
				&& !trackedChange.match(token.argument).hasMatch()) {
				return error(token.column, "invalid_change", QStringLiteral("%1 requires an author index and timestamp.")
					.arg(token.name));
			}
			return true;
		}
		if (token.name == QLatin1String("\\labelwidthstring"))
			return true;
		if (!standalone.contains(token.name))
			return error(token.column, "unknown_layout_command",
				QStringLiteral("Unknown LyX paragraph command %1.").arg(token.name));
		backslash = line.indexOf(QLatin1Char('\\'), end);
	}
	return true;
}


bool SyntaxCheck::checkCommandInset(Token const & token, Frame & frame)
{
	if (frame.command.isEmpty()) {
		if (token.name != QLatin1String("LatexCommand"))
			return error(token.column, "missing_latex_command", QStringLiteral("Expected LatexCommand."));
		if (token.argument.isEmpty() || !tokenAt(token.argument).argument.isEmpty() ||
			!InsetCommandParams::isCompatibleCommand(frame.insetCode, token.argument.toStdString())) {
			return error(token.column, "invalid_latex_command", QStringLiteral("Invalid LatexCommand %1 for this inset.")
				.arg(token.argument));
		}
		frame.command = token.argument;
		return true;
	}
	if (!argumentRequired(token))
		return false;
	if (token.name == QLatin1String("preview"))
		return token.argument == QLatin1String("true") || token.argument == QLatin1String("false")
		       || error(token.column, "invalid_preview", QStringLiteral("Preview requires true or false."));
	InsetCommandParams const params(frame.insetCode, frame.command.toStdString());
	if (!params.hasParam(token.name.toStdString()))
		return unexpected(token, QStringLiteral("LatexCommand %1").arg(frame.command));
	static QRegularExpression const quoted(QStringLiteral(R"syntax(^"(?:[^"\\]|\\.)*"$)syntax"));
	static QRegularExpression const singleWord(QStringLiteral(R"(^[^"\s]+$)"));
	if (!quoted.match(token.argument).hasMatch() && !singleWord.match(token.argument).hasMatch())
		return error(token.column, "invalid_quoted_argument",
			QStringLiteral("Malformed quoted value for %1.").arg(token.name));
	return true;
}


bool SyntaxCheck::checkTable(QString const & line, Token const & token)
{
	Frame & frame = groups_.back();
	QString const tag = line.trimmed();
	auto const opens = [&tag](QLatin1String name) {
		return (tag.startsWith(name + QLatin1Char(' ')) || tag == name + QLatin1Char('>'))
			&& tag.endsWith(QLatin1Char('>'));
	};
	switch (frame.group) {
	case Group::TabularInset:
		if (!frame.hasContent && opens(QLatin1String("<lyxtabular"))) {
			static QRegularExpression const header(QStringLiteral(
				R"table(^<lyxtabular version="([2-9][0-9]*)" rows="([1-9][0-9]*)" columns="([1-9][0-9]*)">$)table"));
			auto const layout = header.match(tag);
			int const rows = layout.captured(2).toInt();
			int const columns = layout.captured(3).toInt();
			if (!layout.hasMatch() || rows <= 0 || columns <= 0 || qint64(rows) * columns > 100000)
				return error(token.column, "invalid_table_size", QStringLiteral("Specify valid table dimensions for at most 100000 cells."));
			frame.hasContent = true;
			push(Group::Table, token, QStringLiteral("</lyxtabular>"));
			groups_.back().rows = rows;
			groups_.back().columns = columns;
			return true;
		}
		break;
	case Group::Table:
		if (!frame.hasContent && opens(QLatin1String("<features"))) {
			frame.hasContent = true;
			return true;
		}
		if (frame.hasContent && frame.children < frame.columns && opens(QLatin1String("<column"))) {
			++frame.children;
			return true;
		}
		if (frame.hasContent && frame.children == frame.columns && frame.rows > 0 && opens(QLatin1String("<row"))) {
			int const columns = frame.columns;
			--frame.rows;
			push(Group::Row, token, QStringLiteral("</row>"));
			groups_.back().columns = columns;
			return true;
		}
		break;
	case Group::Row:
		if (frame.children < frame.columns && opens(QLatin1String("<cell"))) {
			++frame.children;
			push(Group::Cell, token, QStringLiteral("</cell>"));
			return true;
		}
		break;
	case Group::Cell:
		if (!frame.hasContent && token.name == QLatin1String("\\begin_inset")) {
			frame.hasContent = true;
			return openInset(token, true);
		}
		break;
	default:
		break;
	}
	return unexpected(token, QStringLiteral("the LyX table"));
}

struct SourceAuthority {
	QHash<QString, int> protectedValues;
	QSet<QString> graphics;
	QStringList tex;
};


SourceAuthority sourceAuthority(QString const & source)
{
	static auto const protectedHeader = words("\\origin \\master \\bibtex_command \\index_command "
		"\\output_sync_macro \\options \\language_package \\language_options_babel "
		"\\language_options_polyglossia \\biblio_style \\biblatex_bibstyle \\biblatex_citestyle "
		"\\default_output_format \\font_roman_opts \\font_sans_opts \\font_typewriter_opts "
		"\\html_latex_start \\html_latex_end \\pdf_quoted_options \\listings_params");
	static auto const rawHeader = words("\\begin_preamble \\begin_preamble_html \\begin_metadata "
		"\\begin_local_layout \\begin_forced_local_layout \\begin_includeonly "
		"\\begin_modules \\begin_removed_modules");
	static auto const protectedInset = words("External Info script");
	static auto const referenceInset = words("include bibtex");
	static auto const safeGraphics = words("lyxscale display darkModeSensitive scale width height keepAspectRatio "
		"draft scaleBeforeRotation BoundingBox clip rotateAngle rotateOrigin groupId");
	static auto const graphicsFlags = words("darkModeSensitive keepAspectRatio draft scaleBeforeRotation clip");
	static QRegularExpression const insetMarker(QStringLiteral(R"(\\begin_inset[ \t]+(.+)$)"));
	static QRegularExpression const ertBackslash(QStringLiteral(R"((?m)^[ \t]*\\backslash[ \t]*\r?\n)"));
	static QRegularExpression const graphicValue(QStringLiteral(R"(^[+-]?[0-9.A-Za-z%_-]+$)"));
	static QRegularExpression const graphicBounds(QStringLiteral(R"(^[+-]?[0-9.A-Za-z%_-]+(?:[ \t]+[+-]?[0-9.A-Za-z%_-]+){3}$)"));
	static QRegularExpression const extraCommand(QStringLiteral(
		R"([ \t]+\\(?:begin_inset|end_inset|begin_layout|end_layout|end_header|end_body)(?:[ \t]|$))"));
	struct InsetSource {
		QString type;
		QString start;
		QStringList lines;
		bool capture;
	};

	SourceAuthority result;
	QString headerBlock;
	QStringList headerLines;
	bool header = true;
	std::vector<InsetSource> insets;
	for (QString const & line : source.split(QLatin1Char('\n'))) {
		QString const trimmed = line.trimmed();
		Token const token = tokenAt(trimmed);
		if (header) {
			if (!headerBlock.isEmpty()) {
				if (token.name.compare(QStringLiteral("\\end_") + headerBlock.mid(7), Qt::CaseInsensitive) == 0) {
					if (headerBlock == QLatin1String("\\begin_preamble") || headerBlock == QLatin1String("\\begin_metadata"))
						result.tex.append(headerLines.join(QLatin1Char('\n')));
					else
						++result.protectedValues[headerBlock + QLatin1Char('\n') + headerLines.join(QLatin1Char('\n'))];
					headerBlock.clear();
					headerLines.clear();
				} else {
					headerLines.append(line);
				}
				continue;
			}
			if (token.name == QLatin1String("\\end_header"))
				header = false;
			else if (rawHeader.contains(token.name))
				headerBlock = token.name;
			else if (token.name == QLatin1String("\\textclass") || protectedHeader.contains(token.name)
			         || token.argument.contains(QLatin1Char('\\')) || token.argument.contains(QStringLiteral("^^")))
				++result.protectedValues[trimmed];
			continue;
		}

		for (InsetSource & inset : insets)
			if (inset.capture)
				inset.lines.append(line);
		auto const marker = insetMarker.match(line);
		bool const inFormula = !insets.empty() && (insets.back().type == QLatin1String("Formula")
		                       || insets.back().type == QLatin1String("FormulaMacro"));
		if (marker.hasMatch() && !inFormula) {
			QString const payload = marker.captured(1);
			Token const detail = tokenAt(payload);
			QString const type = detail.name;
			if (type == QLatin1String("Graphics") && !detail.argument.isEmpty())
				++result.protectedValues[QStringLiteral("Graphics ") + detail.argument];
			bool const capture = protectedInset.contains(type) || type == QLatin1String("Formula")
				|| type == QLatin1String("FormulaMacro") || type == QLatin1String("ERT")
				|| type == QLatin1String("CommandInset");
			insets.push_back({type, payload, {}, capture});
			continue;
		}
		if (!insets.empty() && token.name == QLatin1String("\\end_inset")) {
			InsetSource frame = std::move(insets.back());
			insets.pop_back();
			if (frame.capture)
				frame.lines.removeLast();
			QString const type = frame.type;
			QString const arg = tokenAt(frame.start).argument;
			if (inFormula) {
				result.tex.append(arg + QLatin1Char('\n') + frame.lines.join(QLatin1Char('\n')));
			} else if (type == QLatin1String("ERT")) {
				QStringList code;
				for (QString const & bodyLine : frame.lines) {
					QString const name = tokenAt(bodyLine).name;
					if (name != QLatin1String("status") && name != QLatin1String("\\begin_layout")
					    && name != QLatin1String("\\end_layout"))
						code.append(bodyLine);
				}
				QString decoded = code.join(QLatin1Char('\n'));
				decoded.replace(ertBackslash, QStringLiteral("\\"));
				result.tex.append(decoded);
			} else if (protectedInset.contains(type) || (type == QLatin1String("CommandInset")
			           && (referenceInset.contains(arg) || std::any_of(frame.lines.cbegin(), frame.lines.cend(), [](QString const & field) {
				           Token const item = tokenAt(field);
				           return item.name == QLatin1String("filename") || item.name == QLatin1String("bibfiles")
				               || item.name == QLatin1String("options") || item.argument.contains(QLatin1Char('\\'))
				               || item.argument.contains(QStringLiteral("^^"));
			           })))) {
				++result.protectedValues[frame.start + QLatin1Char('\n') + frame.lines.join(QLatin1Char('\n'))];
			}
			continue;
		}
		if (!insets.empty() && insets.back().type == QLatin1String("Graphics")) {
			if (token.name == QLatin1String("filename")) {
				QString path = token.argument;
				if (path.startsWith(QLatin1Char('"')) && path.endsWith(QLatin1Char('"')))
					path = path.mid(1, path.size() - 2);
				result.graphics.insert(path);
			} else if (!token.name.isEmpty() && (!safeGraphics.contains(token.name)
			           || (graphicsFlags.contains(token.name) ? !token.argument.isEmpty()
			               : token.name == QLatin1String("BoundingBox") ? !graphicBounds.match(token.argument).hasMatch()
			               : !graphicValue.match(token.argument).hasMatch()))) {
				++result.protectedValues[QStringLiteral("Graphics ") + trimmed];
			}
		}
		if (!insets.empty() && insets.back().type == QLatin1String("listings")
		    && token.name == QLatin1String("lstparams"))
			++result.protectedValues[QStringLiteral("listings ") + trimmed];
		if ((token.name == QLatin1String("<column") || token.name == QLatin1String("<cell"))
		    && (trimmed.contains(QStringLiteral(" special=")) || trimmed.contains(QLatin1Char('\\'))
		        || trimmed.contains(QStringLiteral("^^"))))
			++result.protectedValues[QStringLiteral("table ") + trimmed];
		if (token.name == QLatin1String("\\source_latex") || token.name == QLatin1String("\\source_native")
		    || extraCommand.match(line).hasMatch())
			++result.protectedValues[trimmed];
	}
	return result;
}


bool safeTeX(QString const & source, QSet<QString> const & macros)
{
	static auto const commands = words(
		"alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi "
		"pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega "
		"Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega "
		"frac dfrac tfrac cfrac binom dbinom tbinom sqrt root mathrm mathbf mathit mathsf mathtt "
		"mathbb mathcal mathfrak mathscr boldsymbol bm operatorname text textrm textit textbf "
		"displaystyle textstyle scriptstyle scriptscriptstyle left right middle big Big bigg Bigg "
		"bigl bigr Bigl Bigr biggl biggr Biggl Biggr overline underline overbrace underbrace "
		"widehat widetilde hat tilde bar vec dot ddot dddot acute grave check breve mathring "
		"sum prod coprod int iint iiint oint lim limsup liminf min max sup inf exp log ln "
		"sin cos tan sec csc cot arcsin arccos arctan sinh cosh tanh det dim deg gcd ker hom arg Pr "
		"partial nabla infty ell hbar hslash imath jmath Re Im forall exists nexists emptyset varnothing "
		"in ni notin subset supset subseteq supseteq subsetneq supsetneq cup cap bigcup bigcap "
		"wedge vee land lor neg lnot oplus ominus otimes odot circ bullet cdot times div ast star "
		"pm mp le leq ge geq neq ne approx sim simeq cong equiv propto ll gg prec succ preceq succeq "
		"parallel perp mid nmid not to gets mapsto rightarrow leftarrow leftrightarrow uparrow downarrow "
		"Rightarrow Leftarrow Leftrightarrow longrightarrow longleftarrow longleftrightarrow Longrightarrow "
		"Longleftarrow Longleftrightarrow longmapsto hookrightarrow hookleftarrow lvert rvert vert lVert rVert Vert "
		"langle rangle lceil rceil lfloor rfloor uparrow Uparrow downarrow Downarrow backslash "
		"ldots cdots vdots ddots dots dotsc dotsb dotsm dotsi dotso quad qquad enspace hspace vspace "
		"kern mkern mspace phantom vphantom hphantom overset underset stackrel substack "
		"mathop mathrel mathbin mathord mathopen mathclose mathpunct mathinner limits nolimits "
		"label ref eqref pageref autoref cite citep citet ensuremath begin end tag notag nonumber "
		"color textcolor definecolor mbox fbox rule section subsection paragraph emph textsc "
		"LaTeX TeX today newcommand renewcommand providecommand DeclareMathOperator usepackage");
	static auto const envs = words("align align* alignat alignat* aligned alignedat gather gather* gathered "
		"equation equation* multline multline* split cases dcases rcases array matrix pmatrix "
		"bmatrix Bmatrix vmatrix Vmatrix smallmatrix displaymath math subequations center "
		"flushleft flushright itemize enumerate description");
	static auto const packages = words("amsmath amssymb amsfonts amsthm mathtools bm graphicx "
		"xcolor hyperref booktabs microtype siunitx physics geometry array unicode-math babel "
		"fontspec inputenc fontenc natbib cleveref dsfont mathrsfs upgreek slashed");
	static QRegularExpression const lex(QStringLiteral(R"(\\([A-Za-z@]+|[^\n])|([%]))"));
	static QRegularExpression const environment(QStringLiteral(R"(^\s*\{\s*([A-Za-z]+\*?)\s*\})"));
	static QRegularExpression const package(QStringLiteral(R"(^[ \t]*(?:\[([A-Za-z0-9 ,_-]*)\])?[ \t]*\{([A-Za-z0-9, -]+)\})"));
	static auto const packageOptions = words("utf8 T1 OT1 dvipsnames svgnames x11names sort compress "
		"numbers square round authoryear hidelinks colorlinks a4paper letterpaper");
	static QRegularExpression const declaration(QStringLiteral(R"(^[ \t]*\*?[ \t]*\{?\s*\\([A-Za-z]+)\s*\}?)"));
	static QString const symbols = QStringLiteral("\\{}[]()!,:; .%$&#_~^|/+=>-");
	if (source.contains(QStringLiteral("^^")))
		return false;
	int next = 0;
	for (auto match = lex.match(source, next); match.hasMatch(); match = lex.match(source, next)) {
		next = match.capturedEnd();
		if (!match.captured(2).isEmpty()) {
			int const newline = source.indexOf(QLatin1Char('\n'), next);
			if (newline < 0)
				return true;
			next = newline + 1;
			continue;
		}
		QString const command = match.captured(1);
		if (command == QLatin1String("begin") || command == QLatin1String("end")) {
			auto const arg = environment.match(source.mid(next));
			if (!arg.hasMatch() || !envs.contains(arg.captured(1)))
				return false;
		} else if (command == QLatin1String("usepackage")) {
			auto const arg = package.match(source.mid(next));
			if (!arg.hasMatch())
				return false;
			for (QString const & opt : arg.captured(1).split(QLatin1Char(','), Qt::SkipEmptyParts))
				if (!packageOptions.contains(opt.trimmed()))
					return false;
			for (QString const & name : arg.captured(2).split(QLatin1Char(',')))
				if (!packages.contains(name.trimmed()))
					return false;
		} else if (command == QLatin1String("newcommand") || command == QLatin1String("renewcommand")
		           || command == QLatin1String("providecommand") || command == QLatin1String("DeclareMathOperator")) {
			auto const target = declaration.match(source.mid(next));
			if (!target.hasMatch())
				return false;
			next += target.capturedLength();
		} else if (!commands.contains(command) && !macros.contains(command)
		           && (command.size() != 1 || !symbols.contains(command.at(0)))) {
			return false;
		}
	}
	return true;
}


QSet<QString> safeMacroNames(QStringList const & sources)
{
	static QRegularExpression const declaration(QStringLiteral(
		R"(\\(?:newcommand|renewcommand|providecommand|DeclareMathOperator|(?:g|e|x)?def|let)[ \t]*\*?[ \t]*\{?[ \t]*\\([A-Za-z]+))"));
	static QRegularExpression const complete(QStringLiteral(
		R"(^[ \t]*\\(?:newcommand|renewcommand|providecommand|DeclareMathOperator)\*?[ \t]*\{\\[A-Za-z]+\}[ \t]*(?:\[[0-9]\])?[ \t]*\{.+\}[ \t]*(?:%.*)?$)"));
	QSet<QString> names;
	QSet<QString> opaque;
	for (QString const & source : sources) {
		for (QString const & line : source.split(QLatin1Char('\n'))) {
			auto declarations = declaration.globalMatch(line);
			while (declarations.hasNext()) {
				QString const name = declarations.next().captured(1);
				if (complete.match(line).hasMatch() && safeTeX(line, {})
				    && line.count(QLatin1Char('{')) == line.count(QLatin1Char('}')))
					names.insert(name);
				else
					opaque.insert(name);
			}
		}
	}
	return names.subtract(opaque);
}

} // namespace


QJsonObject validateSyntax(QJsonObject const & request)
{
	QJsonValue const requested = request.value(QStringLiteral("kind"));
	QString const kind = requested.isUndefined() ? QStringLiteral("document") : requested.toString();
	SyntaxCheck validation(kind);
	QJsonValue const source = request.value(QStringLiteral("source"));
	if (kind != QLatin1String("document") && kind != QLatin1String("body"))
		validation.error(1, "invalid_kind", QStringLiteral("The LyX syntax kind must be document or body."));
	else if (!source.isString())
		validation.error(1, "invalid_source", QStringLiteral("LyX source must be a string."));
	else
		validation.check(source.toString());
	return validation.result();
}


QString checkSourceEdit(QString const & original, QString const & candidate,
                        QString const & documentPath, bool unnamed,
                        QString const & restoredBaseline)
{
	SourceAuthority before = sourceAuthority(original);
	SourceAuthority const after = sourceAuthority(candidate);
	QHash<QString, int> existingTeX;
	for (QString const & fragment : before.tex)
		++existingTeX[fragment];
	if (!restoredBaseline.isEmpty()) {
		// Only the server's verified rollback planner can supply this
		// baseline. A rollback can reintroduce earlier document content.
		SourceAuthority const restored = sourceAuthority(restoredBaseline);
		for (auto it = restored.protectedValues.cbegin(); it != restored.protectedValues.cend(); ++it)
			before.protectedValues[it.key()] = std::max(before.protectedValues.value(it.key()), it.value());
		before.graphics.unite(restored.graphics);
		QHash<QString, int> restoredTeX;
		for (QString const & fragment : restored.tex)
			++restoredTeX[fragment];
		for (auto it = restoredTeX.cbegin(); it != restoredTeX.cend(); ++it)
			existingTeX[it.key()] = std::max(existingTeX.value(it.key()), it.value());
	}
	static QRegularExpression const className(QStringLiteral(R"(^\\textclass ([A-Za-z0-9_-]+)$)"));
	static QRegularExpression const moduleName(QStringLiteral(R"(^[A-Za-z0-9_-]+$)"));
	for (auto it = after.protectedValues.cbegin(); it != after.protectedValues.cend(); ++it) {
		if (before.protectedValues.value(it.key()) >= it.value())
			continue;
		QString const & value = it.key();
		auto const textclass = className.match(value);
		if (textclass.hasMatch()) {
			QString const name = textclass.captured(1);
			QString const local = QFileInfo(documentPath).absolutePath() + QLatin1Char('/') + name + QStringLiteral(".layout");
			if (LayoutFileList::get().haveClass(name.toStdString()) && !QFileInfo::exists(local))
				continue;
		}
		if (value.startsWith(QStringLiteral("\\begin_modules\n")) || value.startsWith(QStringLiteral("\\begin_removed_modules\n"))) {
			QStringList list = value.split(QLatin1Char('\n'));
			list.removeFirst();
			if (std::all_of(list.cbegin(), list.cend(), [](QString const & name) {
				auto const * module = theModuleList[name.toStdString()];
				return moduleName.match(name).hasMatch() && module && !module->isLocal();
			}))
				continue;
		}
		return QStringLiteral("The proposal changes a protected file, command, layout, or export setting.");
	}
	for (QString const & path : after.graphics) {
		if (before.graphics.contains(path))
			continue;
		if (unnamed)
			return QStringLiteral("Save this document before attaching a new managed image.");
		QString const profilePath = toqstr(support::package().user_support().absFileName());
		QString const validation = validateSuperLyxManagedAssetReference(documentPath, path, profilePath);
		if (!validation.isEmpty())
			return validation;
	}
	QSet<QString> const macros = safeMacroNames(after.tex);
	for (QString const & fragment : after.tex)
		if (--existingTeX[fragment] < 0 && !safeTeX(fragment, macros))
			return QStringLiteral("A changed TeX block uses a command outside the live document editing scope.");
	return {};
}


bool checkPassThroughEdits(QStringList const & before, QStringList const & after)
{
	QHash<QString, int> existing;
	for (QString const & fragment : before)
		++existing[fragment];
	for (QString const & fragment : after)
		if (--existing[fragment] < 0 && !safeTeX(fragment, {}))
			return false;
	return true;
}

} // namespace live
} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

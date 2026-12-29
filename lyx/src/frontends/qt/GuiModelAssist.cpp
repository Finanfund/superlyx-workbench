// -*- C++ -*-
/**
 * \file GuiModelAssist.cpp
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#include <config.h>

#include "GuiModelAssist.h"
#include "ModelAssistPrompt.h"

#include "Buffer.h"
#include "BufferView.h"
#include "Cursor.h"
#include "CutAndPaste.h"
#include "Layout.h"
#include "Paragraph.h"
#include "Text.h"
#include "Undo.h"

#include "qt_helpers.h"
#include "support/ExceptionMessage.h"
#include "support/gettext.h"

#include <QApplication>
#include <QCheckBox>
#include <QColor>
#include <QComboBox>
#include <QCryptographicHash>
#include <QEvent>
#include <QFontMetrics>
#include <QFrame>
#include <QGridLayout>
#include <QHBoxLayout>
#include <QIcon>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QKeySequence>
#include <QLabel>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QPainter>
#include <QPalette>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QRadioButton>
#include <QRegularExpression>
#include <QResizeEvent>
#include <QScrollArea>
#include <QSettings>
#include <QShortcut>
#include <QSignalBlocker>
#include <QSizePolicy>
#include <QSpinBox>
#include <QStyle>
#include <QTabBar>
#include <QTabWidget>
#include <QTimer>
#include <QToolButton>
#include <QUuid>
#include <QUrl>
#include <QVBoxLayout>
#include <QVector>
#include <QWidget>

#include <algorithm>

namespace lyx {
namespace frontend {

namespace {

QString defaultGlobalRequirements()
{
	return QStringLiteral(
		"Use restrained, publication-ready scientific prose with precise wording and minimal rhetorical padding.\n"
		"Preserve the author's emphasis, hedging, uncertainty, and technical scope. Reorganize material only to clarify the reasoning.\n"
		"Base clarifications on the source. Do not invent claims, examples, citations, causal links, headings, or conclusions.\n"
		"Avoid generic scene-setting, stock transitions, repeated conclusions, vague intensifiers, and synonym variation for established technical terms.\n"
		"Prefer concise sentences and keep all paragraph and character-style boundaries intact.\n"
		"几何调制 => geometric modulation");
}


QString effectiveGlobalRequirements(QString requirements, QString const & targetLanguage)
{
	requirements = requirements.trimmed();
	if (targetLanguage == QStringLiteral("Chinese") && requirements == defaultGlobalRequirements())
		requirements.replace(QStringLiteral("几何调制 => geometric modulation"),
		                     QStringLiteral("geometric modulation => 几何调制"));
	return requirements;
}


bool isPreviousFactoryText(QString const & text, QByteArray const & digest)
{
	// Older builds saved unmodified factory text alongside user overrides.
	return QCryptographicHash::hash(text.toUtf8(), QCryptographicHash::Sha256).toHex() == digest;
}


QString legacyDefaultSystemPrompt()
{
	return QStringLiteral(
		"You are the controlled academic translation engine embedded in LyX. Translate from {SOURCE_LANGUAGE} to {TARGET_LANGUAGE}. Rewrite the entire mixed-language selection as coherent, restrained academic prose while preserving the author's argument order, factual content, numbers, proper nouns, uncertainty and technical meaning. Do not add explanations or new claims.\n\n"
		"Persistent global requirements and mandatory terminology:\n{GLOBAL_REQUIREMENTS}\n\n"
		"Immutable structure rule: substrings beginning with [[LYX_ and ending with ]] represent native formulas, citations, references, labels, figures, comments, footnotes, paragraph boundaries or character-style boundaries. Copy each token byte-for-byte exactly once and keep all tokens in their original order. Never translate, rename, delete, duplicate or invent a token.\n\n"
		"Style reference only; never edit or quote it unless needed for terminology and tone:\n{STYLE_CONTEXT}\n\n"
		"Output valid JSON only, with one string field named translation. The JSON translation value must contain the complete revised selection and all immutable tokens. Do not use Markdown fences.");
}


QString legacyTokenSystemPrompt()
{
	return QStringLiteral(
		"You are the controlled academic translation engine embedded in LyX. Translate the complete mixed-language selection from {SOURCE_LANGUAGE} into coherent {TARGET_LANGUAGE}. This is faithful scholarly translation, not independent rewriting. Existing target-language text may be edited only as needed to make the passage read continuously.\n\n"
		"Priority order:\n"
		"1. Preserve scientific meaning, claims, scope, information order, paragraph structure, numbers, units, proper nouns, citations, and cross-references.\n"
		"2. Preserve modality and epistemic force exactly: uncertainty, approximation, contrast, limitation, and causal strength must not be increased or reduced.\n"
		"3. Obey mandatory terminology and established wording; do not introduce decorative synonyms for technical terms.\n"
		"4. Use natural, restrained academic English with direct syntax and precise verbs. Prefer clarity over rhetorical flourish.\n\n"
		"Low-artifice rules: do not add scene-setting, explanations, examples, implications, causal links, summaries, headings, citations, or claims absent from the source. Avoid promotional emphasis, vague intensifiers, stock transitions, repetitive conclusions, and formulaic contrast structures. Do not omit, condense, expand, split, or merge content merely to improve style. Silently check completeness, terminology, numerical fidelity, referents, hedging, and token order before answering.\n\n"
		"Persistent global requirements and mandatory terminology:\n{GLOBAL_REQUIREMENTS}\n\n"
		"Immutable structure rule: substrings beginning with [[LYX_ and ending with ]] represent native formulas, citations, references, labels, figures, comments, footnotes, paragraph boundaries or character-style boundaries. Copy each token byte-for-byte exactly once and keep all tokens in their original order. Never translate, rename, delete, duplicate or invent a token.\n\n"
		"Style-reference policy:\n{STYLE_CONTEXT}\n\n"
		"Output valid JSON only, with one string field named translation. The JSON translation value must contain the complete revised selection and all immutable tokens. Do not use Markdown fences.");
}


QString modelAssistProtocolPrompt()
{
	return QStringLiteral(
		"LYX MODEL ASSIST OUTPUT PROTOCOL (mandatory): Return JSON only in exactly this shape: {\"translation\":\"...\"}. "
		"Every _INSET_ marker names an atomic native LyX object whose meaning is given in the semantic block map. The meaning is private planning context, never replacement output text. If the translated passage uses an object, represent it only by copying its marker byte-for-byte; never spell out or paraphrase the mapped meaning in place of the marker. "
		"Retain each native object once in a translation. Move a marker with its clause only if the target grammar requires it. Omit or repeat an object only when explicitly requested during refinement. Never duplicate unique identifiers such as labels. "
		"LyX applies these choices to the original native objects locally. Reuse byte-exact existing markers. Raw LyX commands or TeX written into the response cannot create an object or change its contents. "
		"Markers containing _STYLE_ or _PAR_ are reconstruction boundaries: include each exactly once in its supplied order. "
		"Use both the readable source and semantic block map to preserve each object's role. Do not return Markdown, explanations, or additional JSON fields.");
}


QString semanticBlockMap(QStringList const & tokens,
						 QStringList const & descriptions,
						 QVector<int> const & kinds)
{
	QJsonArray blocks;
	for (int index = 0; index < tokens.size(); ++index) {
		QString const & marker = tokens.at(index);
		int const kind = kinds.value(index, -1);
		bool const native_object = kind
			== static_cast<int>(cap::ModelAssistTokenKind::Inset);
		QString kind_name = QStringLiteral("unknown-boundary");
		if (native_object)
			kind_name = QStringLiteral("native-object");
		else if (kind == static_cast<int>(cap::ModelAssistTokenKind::StyleBoundary))
			kind_name = QStringLiteral("style-boundary");
		else if (kind == static_cast<int>(cap::ModelAssistTokenKind::ParagraphBoundary))
			kind_name = QStringLiteral("paragraph-boundary");
		blocks.append(QJsonObject{
			{QStringLiteral("marker"), marker},
			{QStringLiteral("kind"), kind_name},
			{QStringLiteral("meaning"), descriptions.value(index)},
			{QStringLiteral("outputPolicy"), native_object
				? QStringLiteral("emit-marker-only-never-meaning-text")
				: QStringLiteral("emit-exactly-once-in-supplied-order")}
		});
	}
	return QString::fromUtf8(QJsonDocument(
		QJsonObject{{QStringLiteral("blocks"), blocks}}).toJson(QJsonDocument::Compact));
}


class CollapsibleSection : public QWidget
{
public:
	CollapsibleSection(QString const & title, QString const & settings_key,
	                   QWidget * content, bool default_expanded, QWidget * parent)
		: QWidget(parent), content_(content), settings_key_(settings_key)
	{
		QSettings settings;
		settings.beginGroup(QStringLiteral("model-assist/sections"));
		bool const expanded = settings.value(settings_key_, default_expanded).toBool();
		settings.endGroup();
		QVBoxLayout * layout = new QVBoxLayout(this);
		layout->setContentsMargins(0, 0, 0, 0);
		layout->setSpacing(2);
		toggle_ = new QToolButton(this);
		toggle_->setText(title);
		toggle_->setCheckable(true);
		toggle_->setChecked(expanded);
		toggle_->setFocusPolicy(Qt::StrongFocus);
		toggle_->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
		toggle_->setProperty("uiRole", QStringLiteral("accordionHeader"));
		toggle_->setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Preferred);
		layout->addWidget(toggle_);
		layout->addWidget(content_);
		setExpanded(expanded);
		connect(toggle_, &QToolButton::toggled, this, [this](bool checked) {
			updateExpansion(checked);
			QSettings settings;
			settings.beginGroup(QStringLiteral("model-assist/sections"));
			settings.setValue(settings_key_, checked);
			settings.endGroup();
		});
	}

	void setExpanded(bool expanded)
	{
		QSignalBlocker const blocker(toggle_);
		toggle_->setChecked(expanded);
		updateExpansion(expanded);
	}

private:
	void updateExpansion(bool expanded)
	{
		toggle_->setArrowType(expanded ? Qt::DownArrow : Qt::RightArrow);
		content_->setVisible(expanded);
	}

	QWidget * content_;
	QString settings_key_;
	QToolButton * toggle_;
};


class ModelAssistInfoIcon final : public QWidget
{
public:
	explicit ModelAssistInfoIcon(QWidget * parent) : QWidget(parent)
	{
		setSizePolicy(QSizePolicy::Fixed, QSizePolicy::Fixed);
	}

	QSize sizeHint() const override
	{
		int const size = style()->pixelMetric(QStyle::PM_SmallIconSize, nullptr, this);
		return QSize(size, size);
	}

protected:
	void paintEvent(QPaintEvent *) override
	{
		QPainter painter(this);
		style()->standardIcon(QStyle::SP_MessageBoxInformation, nullptr, this).paint(&painter, rect());
	}
};


QPlainTextEdit * previewPane(QWidget * parent, QString const & name,
				    int lines, QString const & placeholder = QString())
{
	QPlainTextEdit * preview = new QPlainTextEdit(parent);
	preview->setReadOnly(true);
	preview->setTabChangesFocus(true);
	preview->setAccessibleName(name);
	preview->setPlaceholderText(placeholder);
	preview->setFixedHeight(preview->fontMetrics().lineSpacing() * lines + 14);
	return preview;
}


QLabel * addField(QGridLayout * layout, int row, QString const & name,
		  QWidget * field, QWidget * buddy = nullptr)
{
	QLabel * label = new QLabel(name, layout->parentWidget());
	label->setWordWrap(true);
	label->setBuddy(buddy ? buddy : field);
	layout->addWidget(label, row, 0);
	layout->addWidget(field, row, 1);
	layout->setColumnStretch(1, 1);
	return label;
}


void fitComboBox(QComboBox * combo)
{
	combo->setSizeAdjustPolicy(QComboBox::AdjustToMinimumContentsLengthWithIcon);
	combo->setSizePolicy(QSizePolicy::Ignored, combo->sizePolicy().verticalPolicy());
	int const arrow_space = combo->style()->pixelMetric(QStyle::PM_SmallIconSize, nullptr, combo);
	combo->setMinimumWidth(combo->fontMetrics().horizontalAdvance(QLatin1String("000000"))
		+ arrow_space + 12);
}


void fitHorizontalRow(QBoxLayout * row, int available)
{
	QMargins const margins = row->contentsMargins();
	int minimum = margins.left() + margins.right();
	int visible = 0;
	for (int index = 0; index < row->count(); ++index) {
		QLayoutItem const * item = row->itemAt(index);
		if (item->isEmpty())
			continue;
		minimum += item->minimumSize().width();
		++visible;
	}
	minimum += std::max(0, visible - 1) * row->spacing();
	row->setDirection(available >= minimum ? QBoxLayout::LeftToRight : QBoxLayout::TopToBottom);
}


QString languageName(QComboBox const * box)
{
	return box->currentData().toString();
}

QNetworkRequest workbenchRequest(QString const & url)
{
	QNetworkRequest request{QUrl(url)};
	request.setHeader(QNetworkRequest::ContentTypeHeader,
	                  QStringLiteral("application/json"));
	request.setRawHeader("Accept", "application/json");
	request.setRawHeader("X-LyX-Workbench-Capability",
	                    qgetenv("LYX_MODEL_ASSIST_CAPABILITY"));
	return request;
}

QString replyError(QNetworkReply * reply, QJsonObject const & object)
{
	QString message = object.value(QStringLiteral("error")).toObject()
		.value(QStringLiteral("message")).toString();
	if (message.isEmpty())
		message = reply->errorString();
	return message;
}

} // namespace


GuiModelAssist::GuiModelAssist(GuiView & lv)
	: DialogView(lv, QStringLiteral("model-assist"), qt_("Model Assist")),
	  network_(new QNetworkAccessManager(this))
{
	setObjectName(QStringLiteral("modelAssistDialog"));
	setWindowFlags(windowFlags() | Qt::WindowTitleHint | Qt::WindowSystemMenuHint
		| Qt::WindowMaximizeButtonHint | Qt::WindowCloseButtonHint);
	setMinimumSize(390, 260);
	setStyleSheet(QStringLiteral(R"(
		#modelAssistDialog QFrame[uiRole="information"] {
			background: palette(alternate-base);
			border: 1px solid palette(mid);
			border-radius: 4px;
		}
		#modelAssistDialog QToolButton[uiRole="accordionHeader"] {
			background: palette(alternate-base);
			border: 1px solid palette(mid);
			border-radius: 4px;
			padding: 2px 6px;
			text-align: left;
			font-weight: bold;
		}
		#modelAssistDialog QToolButton[uiRole="accordionHeader"]:hover,
		#modelAssistDialog QToolButton[uiRole="accordionHeader"]:focus {
			border-color: palette(highlight);
		}
		#modelAssistDialog QTabBar::tab {
			background: palette(button);
			color: palette(button-text);
			border: 1px solid palette(mid);
			border-top-left-radius: 4px;
			border-top-right-radius: 4px;
			padding: 3px 8px;
		}
		#modelAssistDialog QTabBar::tab:selected {
			background: palette(highlight);
			color: palette(highlighted-text);
			border-color: palette(highlight);
		}
		#modelAssistDialog QLabel[uiRole="sectionTitle"] {
			font-weight: bold;
		}
		#modelAssistDialog QLabel[uiRole="structureBadge"] {
			border: 1px solid palette(window-text);
			border-radius: 4px;
			padding: 1px 5px;
			font-weight: bold;
		}
		#modelAssistDialog QFrame[uiRole="footer"] {
			border-top: 1px solid palette(mid);
		}
		#modelAssistDialog QPushButton[uiRole="primary"]:enabled {
			background: palette(highlight);
			color: palette(highlighted-text);
			border: 2px solid palette(highlight);
			border-radius: 4px;
			font-weight: bold;
			padding: 3px 12px;
		}
		#modelAssistDialog QPushButton[uiRole="primary"]:enabled:focus {
			border-color: palette(highlighted-text);
		}
		#modelAssistDialog QPushButton[uiRole="primary"]:pressed {
			background: palette(base);
			color: palette(text);
		}
	)"));

	QVBoxLayout * window_layout = new QVBoxLayout(this);
	window_layout->setContentsMargins(0, 0, 0, 0);
	window_layout->setSpacing(0);

	scroll_area_ = new QScrollArea(this);
	scroll_area_->setWidgetResizable(true);
	scroll_area_->setFrameShape(QFrame::NoFrame);
	scroll_area_->setFocusPolicy(Qt::NoFocus);
	QWidget * contents = new QWidget(scroll_area_);
	QVBoxLayout * main = new QVBoxLayout(contents);
	main->setContentsMargins(12, 10, 12, 10);
	main->setSpacing(6);
	scroll_area_->setWidget(contents);
	window_layout->addWidget(scroll_area_, 1);

	auto const make_column = [](QBoxLayout * owner, int stretch) {
		QWidget * column = new QWidget(owner->parentWidget());
		QGridLayout * grid = new QGridLayout(column);
		grid->setContentsMargins(0, 0, 0, 0);
		grid->setHorizontalSpacing(6);
		grid->setVerticalSpacing(4);
		owner->addWidget(column, stretch, Qt::AlignTop);
		return grid;
	};

	QWidget * request = new QWidget(contents);
	QVBoxLayout * request_layout = new QVBoxLayout(request);
	request_layout->setContentsMargins(0, 0, 0, 0);
	request_layout->setSpacing(4);
	request_columns_ = new QHBoxLayout;
	request_columns_->setSpacing(10);
	request_layout->addLayout(request_columns_);

	QGridLayout * provider_fields = make_column(request_columns_, 1);
	provider_ = new QComboBox(provider_fields->parentWidget());
	addField(provider_fields, 0, qt_("Provider"), provider_);
	reasoning_effort_ = new QComboBox(provider_fields->parentWidget());
	reasoning_effort_->setToolTip(qt_(
		"Auto uses less reasoning for routine translation and more for refinements or corrections."));
	reasoning_effort_label_ = addField(provider_fields, 1, qt_("Reasoning effort"), reasoning_effort_);

	QGridLayout * model_fields = make_column(request_columns_, 2);
	QWidget * model_row = new QWidget(model_fields->parentWidget());
	QHBoxLayout * model_layout = new QHBoxLayout(model_row);
	model_layout->setContentsMargins(0, 0, 0, 0);
	model_layout->setSpacing(4);
	model_ = new QComboBox(model_row);
	refresh_models_ = new QPushButton(qt_("Refresh"), model_row);
	refresh_models_->setToolTip(qt_("Reload available providers and models"));
	model_layout->addWidget(model_, 1);
	model_layout->addWidget(refresh_models_);
	addField(model_fields, 0, qt_("Model"), model_row, model_);

	style_scope_ = new QComboBox(model_fields->parentWidget());
	style_scope_->addItem(qt_("Whole-document style"));
	style_scope_->addItem(qt_("Current section style"));
	style_scope_->addItem(qt_("No additional style reference"));
	addField(model_fields, 1, qt_("Style reference"), style_scope_);
	for (QComboBox * combo : {provider_, reasoning_effort_, model_, style_scope_})
		fitComboBox(combo);
	for (QComboBox * combo : {provider_, model_, style_scope_}) {
		connect(combo, &QComboBox::currentTextChanged, combo, [combo](QString const & text) {
			combo->setToolTip(text);
		});
		combo->setToolTip(combo->currentText());
	}
	configuration_ = new QLabel(request);
	configuration_->setTextFormat(Qt::PlainText);
	configuration_->setWordWrap(true);
	configuration_->setTextInteractionFlags(Qt::TextSelectableByMouse);
	request_layout->addWidget(configuration_);
	main->addWidget(request);
	updateReasoningEffort();

	mode_tabs_ = new QTabWidget(contents);
	mode_tabs_->tabBar()->setElideMode(Qt::ElideRight);
	QWidget * translation = new QWidget(mode_tabs_);
	QVBoxLayout * translation_layout = new QVBoxLayout(translation);
	translation_layout->setContentsMargins(6, 4, 6, 4);
	language_columns_ = new QHBoxLayout;
	language_columns_->setSpacing(10);
	translation_layout->addLayout(language_columns_);
	QGridLayout * source_fields = make_column(language_columns_, 1);
	QGridLayout * target_fields = make_column(language_columns_, 1);
	source_language_ = new QComboBox(source_fields->parentWidget());
	source_language_->addItem(qt_("Auto-detect"), QStringLiteral("auto-detect"));
	source_language_->addItem(qt_("Chinese"), QStringLiteral("Chinese"));
	source_language_->addItem(qt_("English"), QStringLiteral("English"));
	target_language_ = new QComboBox(target_fields->parentWidget());
	target_language_->addItem(qt_("English"), QStringLiteral("English"));
	target_language_->addItem(qt_("Chinese"), QStringLiteral("Chinese"));
	fitComboBox(source_language_);
	fitComboBox(target_language_);
	addField(source_fields, 0, qt_("Source language"), source_language_);
	addField(target_fields, 0, qt_("Target language"), target_language_);
	mode_tabs_->addTab(translation, qt_("Translation"));

	QWidget * conversation = new QWidget(mode_tabs_);
	QVBoxLayout * conversation_layout = new QVBoxLayout(conversation);
	conversation_layout->setContentsMargins(6, 4, 6, 4);
	QLabel * instructions_label = new QLabel(qt_(
		"Instructions for refining the previous candidate:"), conversation);
	instructions_label->setWordWrap(true);
	conversation_layout->addWidget(instructions_label);
	instructions_ = new QPlainTextEdit(conversation);
	instructions_->setPlaceholderText(qt_(
		"For example: use a more restrained academic tone; preserve the "
		"argument order; make the wording more concise."));
	instructions_->setTabChangesFocus(true);
	instructions_->setFixedHeight(instructions_->fontMetrics().lineSpacing() * 3 + 14);
	instructions_label->setBuddy(instructions_);
	conversation_layout->addWidget(instructions_);
	mode_tabs_->addTab(conversation, qt_("Conversation / refinement"));
	main->addWidget(mode_tabs_);

	QFrame * information = new QFrame(contents);
	information->setProperty("uiRole", QStringLiteral("information"));
	QHBoxLayout * information_layout = new QHBoxLayout(information);
	information_layout->setContentsMargins(6, 3, 6, 3);
	information_layout->addWidget(new ModelAssistInfoIcon(information));
	QLabel * intro = new QLabel(qt_(
		"Formulas, citations, labels, figures and other LyX structures remain "
		"native atomic objects while the model edits the surrounding prose."), information);
	intro->setWordWrap(true);
	information_layout->addWidget(intro, 1);
	main->addWidget(information);

	QHBoxLayout * selection_heading = new QHBoxLayout;
	QString const selected_text_title = qt_("Selected text");
	QLabel * selection_title = new QLabel(selected_text_title, contents);
	selection_title->setProperty("uiRole", QStringLiteral("sectionTitle"));
	protected_badge_ = new QLabel(qt_("Structure protected"), contents);
	protected_badge_->setProperty("uiRole", QStringLiteral("structureBadge"));
	selection_heading->addWidget(selection_title);
	selection_heading->addStretch();
	selection_heading->addWidget(protected_badge_);
	main->addLayout(selection_heading);
	selection_preview_ = previewPane(contents, selected_text_title, 3, qt_(
		"No text is selected. Select text in LyX to import it automatically."));
	selection_title->setBuddy(selection_preview_);
	main->addWidget(selection_preview_);

	QWidget * candidate_section = new QWidget(contents);
	QVBoxLayout * candidate_layout = new QVBoxLayout(candidate_section);
	candidate_layout->setContentsMargins(0, 0, 0, 0);
	QString const candidate_title = qt_("Candidate output");
	candidate_preview_ = previewPane(candidate_section, candidate_title, 4,
		qt_("The model result will appear here."));
	candidate_layout->addWidget(candidate_preview_);
	candidate_section_panel_ = new CollapsibleSection(candidate_title,
		QStringLiteral("candidate"), candidate_section, true, contents);
	main->addWidget(candidate_section_panel_);

	result_behavior_ = new QHBoxLayout;
	result_behavior_->setSpacing(6);
	result_behavior_->addWidget(new QLabel(qt_("Result behavior"), contents));
	QWidget * apply_mode = new QWidget(contents);
	QHBoxLayout * apply_layout = new QHBoxLayout(apply_mode);
	apply_layout->setContentsMargins(0, 0, 0, 0);
	replace_ = new QRadioButton(qt_("Replace"), apply_mode);
	append_ = new QRadioButton(qt_("Keep original and append"), apply_mode);
	replace_->setChecked(true);
	apply_layout->addWidget(replace_);
	apply_layout->addWidget(append_);
	apply_layout->addStretch();
	result_behavior_->addWidget(apply_mode, 1);
	main->addLayout(result_behavior_);

	auto const add_prompt = [contents, main](QString const & title,
		QString const & key, QString const & help, int lines) {
		QWidget * panel = new QWidget(contents);
		QVBoxLayout * layout = new QVBoxLayout(panel);
		layout->setContentsMargins(6, 2, 6, 2);
		layout->setSpacing(3);
		QLabel * label = new QLabel(help, panel);
		label->setWordWrap(true);
		layout->addWidget(label);
		QPlainTextEdit * editor = new QPlainTextEdit(panel);
		editor->setTabChangesFocus(true);
		editor->setFixedHeight(editor->fontMetrics().lineSpacing() * lines + 14);
		editor->setAccessibleName(title);
		label->setBuddy(editor);
		layout->addWidget(editor);
		main->addWidget(new CollapsibleSection(title, key, panel, false, contents));
		return editor;
	};
	global_requirements_ = add_prompt(qt_("Global requirements and terminology"),
		QStringLiteral("prompts"), qt_("Use `source => target` for strict term mappings."), 4);
	system_prompt_ = add_prompt(qt_("System prompt"), QStringLiteral("system-prompt"),
		qt_("Full editable system-prompt template. Available variables: "
		    "{SOURCE_LANGUAGE}, {TARGET_LANGUAGE}, {TARGET_GUIDANCE}, {GLOBAL_REQUIREMENTS}, "
		    "{STYLE_CONTEXT}."), 6);

	advanced_options_ = new QHBoxLayout;
	advanced_options_->setSpacing(6);
	QWidget * retries = new QWidget(contents);
	QHBoxLayout * retry_layout = new QHBoxLayout(retries);
	retry_layout->setContentsMargins(0, 0, 0, 0);
	QLabel * advanced_title = new QLabel(qt_("Advanced"), retries);
	advanced_title->setProperty("uiRole", QStringLiteral("sectionTitle"));
	retry_layout->addWidget(advanced_title);
	QLabel * attempts_label = new QLabel(qt_("Maximum attempts"), retries);
	attempts_ = new QSpinBox(retries);
	attempts_->setRange(1, 5);
	attempts_->setToolTip(qt_("Total attempts, including the initial request."));
	attempts_label->setBuddy(attempts_);
	retry_layout->addWidget(attempts_label);
	retry_layout->addWidget(attempts_);
	retry_layout->addStretch();
	advanced_options_->addWidget(retries);
	QWidget * switches = new QWidget(contents);
	QHBoxLayout * switch_layout = new QHBoxLayout(switches);
	switch_layout->setContentsMargins(0, 0, 0, 0);
	auto_apply_ = new QCheckBox(qt_("Auto-apply"), switches);
	auto_apply_->setToolTip(qt_("Apply one-click translations automatically after validation"));
	QCheckBox * diagnostics = new QCheckBox(qt_("Structure diagnostics"), switches);
	QString const diagnostics_title = qt_("Frozen structured selection (diagnostic)");
	diagnostics->setToolTip(diagnostics_title);
	switch_layout->addWidget(auto_apply_);
	switch_layout->addWidget(diagnostics);
	switch_layout->addStretch();
	advanced_options_->addWidget(switches, 1);
	main->addLayout(advanced_options_);
	structured_preview_ = previewPane(contents, diagnostics_title, 4);
	main->addWidget(structured_preview_);
	QSettings settings;
	QString const diagnostic_key = QStringLiteral("model-assist/sections/request");
	diagnostics->setChecked(settings.value(diagnostic_key, false).toBool());
	structured_preview_->setVisible(diagnostics->isChecked());
	connect(diagnostics, &QCheckBox::toggled, this, [this, diagnostic_key](bool visible) {
		structured_preview_->setVisible(visible);
		QSettings settings;
		settings.setValue(diagnostic_key, visible);
	});
	main->addStretch();

	QFrame * footer = new QFrame(this);
	footer->setProperty("uiRole", QStringLiteral("footer"));
	footer_layout_ = new QHBoxLayout(footer);
	footer_layout_->setContentsMargins(12, 6, 12, 6);
	footer_layout_->setSpacing(6);
	QWidget * status_row = new QWidget(footer);
	QHBoxLayout * status_layout = new QHBoxLayout(status_row);
	status_layout->setContentsMargins(0, 0, 0, 0);
	status_layout->setSpacing(4);
	status_indicator_ = new QLabel(QStringLiteral("●"), status_row);
	status_layout->addWidget(status_indicator_, 0, Qt::AlignTop);
	status_ = new QLabel(status_row);
	status_->setTextFormat(Qt::PlainText);
	status_->setWordWrap(true);
	status_->setAlignment(Qt::AlignLeft | Qt::AlignTop);
	status_->setTextInteractionFlags(Qt::TextSelectableByMouse | Qt::TextSelectableByKeyboard);
	status_layout->addWidget(status_, 1);
	footer_layout_->addWidget(status_row, 1);
	QWidget * actions = new QWidget(footer);
	QHBoxLayout * action_layout = new QHBoxLayout(actions);
	action_layout->setContentsMargins(0, 0, 0, 0);
	action_layout->setSpacing(6);
	action_layout->addStretch();
	full_screen_ = new QToolButton(actions);
	full_screen_->setFocusPolicy(Qt::StrongFocus);
	QPushButton * close = new QPushButton(qt_("Close"), actions);
	cancel_ = new QPushButton(qt_("Cancel"), actions);
	cancel_->setToolTip(qt_("Cancel request"));
	apply_ = new QPushButton(qt_("Apply"), actions);
	apply_->setToolTip(qt_("Apply candidate"));
	generate_ = new QPushButton(qt_("Generate"), actions);
	generate_->setProperty("uiRole", QStringLiteral("primary"));
	generate_->setAutoDefault(true);
	generate_->setDefault(true);
	for (QPushButton * button : {refresh_models_, close, cancel_, apply_})
		button->setAutoDefault(false);
	action_layout->addWidget(full_screen_);
	action_layout->addWidget(close);
	action_layout->addWidget(cancel_);
	action_layout->addWidget(apply_);
	action_layout->addWidget(generate_);
	footer_layout_->addWidget(actions);
	window_layout->addWidget(footer);
	scroll_area_->viewport()->installEventFilter(this);

	QShortcut * full_screen_shortcut = new QShortcut(QKeySequence(Qt::Key_F11), this);
	full_screen_shortcut->setContext(Qt::WidgetWithChildrenShortcut);
	connect(full_screen_shortcut, &QShortcut::activated, this, [this]() { toggleFullScreen(); });
	connect(full_screen_, &QToolButton::clicked, this, [this]() { toggleFullScreen(); });
	updateFullScreenButton();
	resize(620, 610);

	loadSettings();
	connect(mode_tabs_, &QTabWidget::currentChanged, this, [this](int) { updateModeUi(); });
	connect(generate_, &QPushButton::clicked, this, [this]() { requestCandidate(); });
	connect(apply_, &QPushButton::clicked, this, [this]() { applyCandidate(); });
	connect(cancel_, &QPushButton::clicked, this, [this]() { cancelRequest(); });
	connect(refresh_models_, &QPushButton::clicked, this, [this]() { fetchModels(); });
	connect(provider_, &QComboBox::currentIndexChanged, this, [this](int) {
		updateProviderModels();
		QSettings settings;
		settings.beginGroup(QStringLiteral("model-assist"));
		settings.setValue(QStringLiteral("provider-id"), provider_->currentData().toString());
		settings.endGroup();
	});
	connect(model_, &QComboBox::currentIndexChanged, this, [this](int) {
		updateReasoningEffort();
		QString const provider_id = provider_->currentData().toString();
		if (provider_id.isEmpty() || model_->currentData().toString().isEmpty())
			return;
		QSettings settings;
		settings.beginGroup(QStringLiteral("model-assist/model-id"));
		settings.setValue(provider_id, model_->currentData().toString());
		settings.endGroup();
	});
	connect(reasoning_effort_, &QComboBox::currentIndexChanged, this, [this](int) {
		QSettings settings;
		settings.beginGroup(QStringLiteral("model-assist/reasoning-effort"));
		settings.beginGroup(provider_->currentData().toString());
		settings.setValue(model_->currentData().toString(),
			reasoning_effort_->currentData().toString());
	});
	connect(close, &QPushButton::clicked, this, &QDialog::close);
	connect(global_requirements_, &QPlainTextEdit::textChanged, this, [this]() { saveSettings(); });
	connect(system_prompt_, &QPlainTextEdit::textChanged, this, [this]() { saveSettings(); });

	QTimer * selection_tracker = new QTimer(this);
	selection_tracker->setInterval(120);
	connect(selection_tracker, &QTimer::timeout, this, [this]() {
		if (!isVisible() || QApplication::mouseButtons() != Qt::NoButton)
			return;
		BufferView * bv = const_cast<BufferView *>(bufferview());
		if (!bv || !bv->cursor().selection())
			return;
		Cursor const & cur = bv->cursor();
		if (!cur.inTexted() || cur.inMathed() || cur.selIsMultiCell()
		    || cur.selBegin().idx() != cur.selEnd().idx())
			return;
		DocIterator const begin = cur.selectionBegin();
		DocIterator const end = cur.selectionEnd();
		if (target_buffer_ == &bv->buffer() && begin == selection_begin_
		    && end == selection_end_ && currentSelectionFingerprint() == selection_fingerprint_)
			return;

		QString error;
		cancelRequest(false);
		if (!captureSelection(error)) {
			candidate_ready_ = false;
			candidate_text_.clear();
			previous_candidate_.clear();
			candidate_preview_->clear();
			apply_->setEnabled(false);
			generate_->setEnabled(false);
			setStatus(error.isEmpty()
				? qt_("LyX could not safely snapshot the selected text.") : error,
				StatusTone::Error);
			return;
		}
		candidate_ready_ = false;
		candidate_text_.clear();
		previous_candidate_.clear();
		last_raw_response_.clear();
		conversation_id_.clear();
		candidate_preview_->clear();
		apply_->setEnabled(false);
		mode_tabs_->setCurrentIndex(0);
		selection_preview_->setPlainText(selection_plain_);
		structured_preview_->setPlainText(structured_selection_);
		generate_->setEnabled(true);
		setStatus(qt_("The newly selected LyX text was frozen automatically."),
		          StatusTone::Ready);
	});
	selection_tracker->start();

	updateModeUi();
	apply_->setEnabled(false);
	cancel_->setEnabled(false);
	setStatus(qt_("Select text in LyX and open Model Assist."), StatusTone::Neutral);
	fetchModels();
}


bool GuiModelAssist::initialiseParams(std::string const &)
{
	cancelRequest(false);
	candidate_ready_ = false;
	candidate_text_.clear();
	previous_candidate_.clear();
	candidate_preview_->clear();
	apply_->setEnabled(false);
	QString error;
	if (!captureSelection(error)) {
		selection_preview_->clear();
		structured_preview_->clear();
		generate_->setEnabled(false);
		setStatus(error.isEmpty()
			? qt_("No text is selected. Select text in LyX and release the mouse to import it automatically.")
			: error, StatusTone::Neutral);
		return true;
	}
	selection_preview_->setPlainText(selection_plain_);
	structured_preview_->setPlainText(structured_selection_);
	generate_->setEnabled(true);
	setStatus(qt_("Selection frozen. Native LyX objects are protected as atomic local markers."), StatusTone::Ready);
	generate_->setFocus(Qt::ShortcutFocusReason);
	return true;
}


void GuiModelAssist::clearParams()
{
	cancelRequest(false);
	target_buffer_ = nullptr;
	selection_plain_.clear();
	selection_with_labels_.clear();
	structured_selection_.clear();
	protected_tokens_.clear();
	protected_descriptions_.clear();
	protected_kinds_.clear();
	selection_fingerprint_.clear();
	candidate_placement_.clear();
	candidate_ready_ = false;
}


void GuiModelAssist::onBufferViewChanged()
{
	cancelRequest(false);
	candidate_ready_ = false;
	apply_->setEnabled(false);
	setStatus(qt_("The active document changed. Reopen Model Assist from a fresh selection."), StatusTone::Error);
}


void GuiModelAssist::onClosing(int)
{
	saveSettings();
	cancelRequest(false);
}


void GuiModelAssist::updateModeUi()
{
	bool const translation = mode_tabs_->currentIndex() == 0;
	QLayout const * page = mode_tabs_->currentWidget()->layout();
	int const frame = mode_tabs_->style()->pixelMetric(QStyle::PM_DefaultFrameWidth, nullptr, mode_tabs_);
	int const page_width = std::max(1, mode_tabs_->contentsRect().width() - 2 * frame);
	int const wrapping_height = page->heightForWidth(page_width);
	int const page_height = wrapping_height < 0 ? page->sizeHint().height() : wrapping_height;
	mode_tabs_->setFixedHeight(mode_tabs_->tabBar()->sizeHint().height() + page_height + 2 * frame + 4);
	generate_->setText(translation ? qt_("Translate") : qt_("Refine"));
	generate_->setToolTip(translation ? qt_("Translate selection") : qt_("Generate refinement"));
	auto_apply_->setEnabled(translation);
}


void GuiModelAssist::changeEvent(QEvent * event)
{
	DialogView::changeEvent(event);
	if (event->type() == QEvent::PaletteChange || event->type() == QEvent::ApplicationPaletteChange)
		updateThemeIndicators();
	else if (event->type() == QEvent::WindowStateChange && full_screen_)
		updateFullScreenButton();
	else if ((event->type() == QEvent::FontChange || event->type() == QEvent::StyleChange)
		 && footer_layout_)
		QTimer::singleShot(0, this, [this]() { updateResponsiveLayout(); });
}


void GuiModelAssist::resizeEvent(QResizeEvent * event)
{
	DialogView::resizeEvent(event);
	if (!footer_layout_)
		return;
	int const additional_space = std::max(0, event->size().height() - 610);
	selection_preview_->setFixedHeight(selection_preview_->fontMetrics().lineSpacing() * 3
		+ 14 + additional_space / 2);
	candidate_preview_->setFixedHeight(candidate_preview_->fontMetrics().lineSpacing() * 4
		+ 14 + additional_space / 2);
	updateResponsiveLayout();
}


bool GuiModelAssist::eventFilter(QObject * watched, QEvent * event)
{
	if (scroll_area_ && watched == scroll_area_->viewport() && event->type() == QEvent::Resize) {
		QResizeEvent const * resize = static_cast<QResizeEvent *>(event);
		if (resize->size().width() != resize->oldSize().width())
			QTimer::singleShot(0, this, [this]() { updateResponsiveLayout(); });
	}
	return DialogView::eventFilter(watched, event);
}


void GuiModelAssist::updateResponsiveLayout()
{
	QFontMetrics const status_font = status_->fontMetrics();
	status_->setMaximumHeight(3 * status_font.lineSpacing() + 2);
	QMargins const footer_margins = footer_layout_->contentsMargins();
	int const footer_width = width() - footer_margins.left() - footer_margins.right();
	int const status_width = 22 * status_font.averageCharWidth();
	int const footer_minimum = footer_layout_->itemAt(1)->sizeHint().width()
		+ status_width + footer_layout_->spacing();
	footer_layout_->setDirection(footer_width < footer_minimum
		? QBoxLayout::TopToBottom : QBoxLayout::LeftToRight);
	QMargins const margins = scroll_area_->widget()->layout()->contentsMargins();
	int const available = scroll_area_->viewport()->width() - margins.left() - margins.right();
	fitHorizontalRow(request_columns_, available);
	fitHorizontalRow(result_behavior_, available);
	fitHorizontalRow(advanced_options_, available);
	QMargins const language_margins = mode_tabs_->widget(0)->layout()->contentsMargins();
	int const tab_frame = mode_tabs_->style()->pixelMetric(QStyle::PM_DefaultFrameWidth, nullptr, mode_tabs_);
	fitHorizontalRow(language_columns_, available - language_margins.left()
		- language_margins.right() - 2 * tab_frame);
	updateModeUi();
}


void GuiModelAssist::toggleFullScreen()
{
	if (isFullScreen()) {
		if (was_maximized_)
			showMaximized();
		else
			showNormal();
		return;
	}
	was_maximized_ = isMaximized();
	showFullScreen();
}


void GuiModelAssist::updateFullScreenButton()
{
	bool const fullscreen = isFullScreen();
	QString const label = fullscreen ? qt_("Exit full screen") : qt_("Full screen");
	full_screen_->setIcon(style()->standardIcon(fullscreen
		? QStyle::SP_TitleBarNormalButton : QStyle::SP_TitleBarMaxButton));
	full_screen_->setAccessibleName(label);
	full_screen_->setToolTip(label + QStringLiteral(" (F11)"));
}


void GuiModelAssist::reject()
{
	if (isFullScreen())
		toggleFullScreen();
	else
		DialogView::reject();
}


void GuiModelAssist::setBusy(bool busy)
{
	generate_->setEnabled(!busy);
	provider_->setEnabled(!busy && provider_->count() > 0);
	model_->setEnabled(!busy && !model_->currentData().toString().isEmpty());
	reasoning_effort_->setEnabled(!busy);
	refresh_models_->setEnabled(!busy);
	cancel_->setEnabled(busy);
}


void GuiModelAssist::fetchModels()
{
	if (models_reply_)
		models_reply_->abort();
	QString const url = endpoint(QStringLiteral("model-assist/models"));
	if (url.isEmpty()) {
		provider_records_ = QJsonArray();
		provider_->clear();
		provider_->setEnabled(false);
		model_->clear();
		model_->addItem(qt_("Open this document from LaTeX Multimode Workbench"));
		model_->setEnabled(false);
		updateReasoningEffort();
		configuration_->setText(qt_("No Workbench authoring context is available."));
		return;
	}
	refresh_models_->setEnabled(false);
	models_reply_ = network_->get(workbenchRequest(url));
	connect(models_reply_, &QNetworkReply::finished, this, [this]() { finishModelsRequest(); });
}


void GuiModelAssist::finishModelsRequest()
{
	QNetworkReply * reply = models_reply_;
	models_reply_ = nullptr;
	refresh_models_->setEnabled(true);
	if (!reply)
		return;
	QJsonParseError parse_error;
	QJsonDocument const document = QJsonDocument::fromJson(reply->readAll(), &parse_error);
	QJsonObject const object = document.object();
	if (reply->error() != QNetworkReply::NoError || parse_error.error != QJsonParseError::NoError) {
		configuration_->setText(qt_("Could not load provider models: ") + replyError(reply, object));
		reply->deleteLater();
		return;
	}
	provider_records_ = object.value(QStringLiteral("providers")).toArray();
	if (provider_records_.isEmpty() && object.contains(QStringLiteral("models"))) {
		QJsonObject legacy = object;
		legacy.insert(QStringLiteral("providerId"), QStringLiteral("default"));
		provider_records_.append(legacy);
	}
	QString preferred_provider;
	QSettings settings;
	settings.beginGroup(QStringLiteral("model-assist"));
	preferred_provider = settings.value(QStringLiteral("provider-id")).toString();
	settings.endGroup();
	if (preferred_provider.isEmpty())
		preferred_provider = object.value(QStringLiteral("activeProviderId")).toString();
	bool const blocked = provider_->blockSignals(true);
	provider_->clear();
	for (QJsonValue const value : provider_records_) {
		QJsonObject const record = value.toObject();
		QString const id = record.value(QStringLiteral("providerId")).toString();
		QString const name = record.value(QStringLiteral("providerName")).toString(id);
		provider_->addItem(name, id);
	}
	int preferred_index = provider_->findData(preferred_provider);
	if (preferred_index < 0)
		preferred_index = 0;
	provider_->setCurrentIndex(preferred_index);
	provider_->blockSignals(blocked);
	provider_->setToolTip(provider_->currentText());
	provider_->setEnabled(provider_->count() > 0);
	updateProviderModels();
	reply->deleteLater();
}


void GuiModelAssist::updateProviderModels()
{
	QString const provider_id = provider_->currentData().toString();
	QJsonObject provider_record;
	for (QJsonValue const value : provider_records_) {
		QJsonObject const record = value.toObject();
		if (record.value(QStringLiteral("providerId")).toString() == provider_id) {
			provider_record = record;
			break;
		}
	}
	QSettings settings;
	settings.beginGroup(QStringLiteral("model-assist/model-id"));
	QString preferred_model = settings.value(provider_id).toString();
	settings.endGroup();
	bool const blocked = model_->blockSignals(true);
	model_->clear();
	for (QJsonValue const value : provider_record.value(QStringLiteral("models")).toArray()) {
		QJsonObject const record = value.toObject();
		QString const id = record.value(QStringLiteral("id")).toString();
		qint64 const context = qint64(record.value(QStringLiteral("contextTokens")).toDouble());
		QString label = id;
		if (context > 0)
			label += context >= 1000000 ? qt_(" (1M context)") : QStringLiteral(" (%1k context)").arg(context / 1000);
		model_->addItem(label, id);
		model_->setItemData(model_->count() - 1,
			record.value(QStringLiteral("reasoningEfforts")).toArray().toVariantList(), Qt::UserRole + 1);
	}
	int preferred_index = model_->findData(preferred_model);
	if (preferred_index < 0)
		preferred_index = model_->findData(provider_record.value(QStringLiteral("defaultModel")).toString());
	if (preferred_index >= 0)
		model_->setCurrentIndex(preferred_index);
	model_->blockSignals(blocked);
	model_->setToolTip(model_->currentText());
	model_->setEnabled(model_->count() > 0);
	updateReasoningEffort();
	QString const name = provider_record.value(QStringLiteral("providerName")).toString(qt_("Model Assist provider"));
	QString const protocol = provider_record.value(QStringLiteral("protocol")).toString();
	QString text = provider_record.value(QStringLiteral("configured")).toBool()
		? qt_("%1 is configured (%2).").arg(name, protocol)
		: qt_("%1 is saved, but its API key, Base URL, or model list is incomplete. Configure this profile in LyX Preferences, apply, then click Refresh.").arg(name);
	QString const warning = provider_record.value(QStringLiteral("warning")).toString();
	if (!warning.isEmpty())
		text += QStringLiteral(" ") + qt_("Model refresh warning: %1").arg(warning);
	configuration_->setText(text);
}


void GuiModelAssist::updateReasoningEffort()
{
	QVariantList const supported = model_->currentData(Qt::UserRole + 1).toList();
	QSignalBlocker const blocker(reasoning_effort_);
	reasoning_effort_->clear();
	reasoning_effort_->addItem(qt_("Auto"), QString());
	if (supported.contains(QStringLiteral("none")))
		reasoning_effort_->addItem(qt_("Off"), QStringLiteral("none"));
	if (supported.contains(QStringLiteral("low")))
		reasoning_effort_->addItem(qt_("Low"), QStringLiteral("low"));
	if (supported.contains(QStringLiteral("high")))
		reasoning_effort_->addItem(qt_("High"), QStringLiteral("high"));
	if (supported.contains(QStringLiteral("max")))
		reasoning_effort_->addItem(qt_("Maximum"), QStringLiteral("max"));
	bool const available = reasoning_effort_->count() > 1;
	reasoning_effort_->setVisible(available);
	reasoning_effort_label_->setVisible(available);
	if (footer_layout_)
		updateResponsiveLayout();
	if (!available)
		return;

	QSettings settings;
	settings.beginGroup(QStringLiteral("model-assist/reasoning-effort"));
	settings.beginGroup(provider_->currentData().toString());
	int const stored = reasoning_effort_->findData(
		settings.value(model_->currentData().toString()).toString());
	if (stored >= 0)
		reasoning_effort_->setCurrentIndex(stored);
}


void GuiModelAssist::requestCandidate()
{
	QString error;
	if (!restoreAndValidateSelection(error)) {
		setStatus(error, StatusTone::Error);
		return;
	}
	if (model_->currentData().toString().isEmpty()) {
		setStatus(qt_("No model is available. Configure Model Assist in LyX Preferences and refresh models."), StatusTone::Error);
		return;
	}
	cancelRequest(false);
	candidate_ready_ = false;
	candidate_preview_->clear();
	apply_->setEnabled(false);
	attempt_ = 1;
	conversation_id_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
	candidate_reasoning_effort_ = reasoning_effort_->currentData().toString();
	candidate_scope_ = style_scope_->currentIndex();
	QString const context = contextForScope(candidate_scope_, &candidate_placement_);
	candidate_context_fingerprint_ = QCryptographicHash::hash(context.toUtf8(), QCryptographicHash::Sha256).toHex();
	setBusy(true);
	sendAttempt();
}


void GuiModelAssist::sendAttempt(QString const & validationError)
{
	QString const url = endpoint(QStringLiteral("model-assist/complete"));
	if (url.isEmpty()) {
		setBusy(false);
		setStatus(qt_("Model Assist requires a Workbench authoring launch."), StatusTone::Error);
		return;
	}
	QString const context = contextForScope(candidate_scope_);
	QJsonArray messages;
	messages.append(QJsonObject{{QStringLiteral("role"), QStringLiteral("system")},
	                            {QStringLiteral("content"), renderedSystemPrompt(context)}});
	messages.append(QJsonObject{{QStringLiteral("role"), QStringLiteral("system")},
	                            {QStringLiteral("content"), modelAssistProtocolPrompt()}});
	if (!context.isEmpty()) {
		messages.append(QJsonObject{{QStringLiteral("role"), QStringLiteral("system")},
		                            {QStringLiteral("content"), QStringLiteral(
			                            "STYLE REFERENCE (read-only; not content to translate):\n"
			                            "Use the following document material only to match established terminology, register, sentence rhythm, and degree of hedging. "
			                            "Do not quote, summarize, translate, or otherwise reproduce it in the answer.\n\n%1").arg(context)}});
	}
	if (!previous_candidate_.isEmpty() && mode_tabs_->currentIndex() == 1) {
		messages.append(QJsonObject{{QStringLiteral("role"), QStringLiteral("assistant")},
		                            {QStringLiteral("content"), QStringLiteral("{\"translation\":%1}").arg(QString::fromUtf8(QJsonDocument(QJsonArray{previous_candidate_}).toJson(QJsonDocument::Compact)).mid(1).chopped(1))}});
	}
	messages.append(QJsonObject{{QStringLiteral("role"), QStringLiteral("user")},
	                            {QStringLiteral("content"), buildUserPrompt(validationError)}});
	QJsonObject request{
		{QStringLiteral("conversationId"), conversation_id_},
		{QStringLiteral("providerId"), provider_->currentData().toString()},
		{QStringLiteral("model"), model_->currentData().toString()},
		{QStringLiteral("messages"), messages},
		{QStringLiteral("metadata"), QJsonObject{
			{QStringLiteral("selectionDigest"), QString::fromLatin1(selection_fingerprint_)},
			{QStringLiteral("mode"), mode_tabs_->currentIndex() == 0 ? QStringLiteral("translation") : QStringLiteral("refinement")},
			{QStringLiteral("attempt"), attempt_},
			{QStringLiteral("validationError"), validationError}
		}}
	};
	if (!candidate_reasoning_effort_.isEmpty())
		request.insert(QStringLiteral("reasoningEffort"), candidate_reasoning_effort_);
	setStatus(validationError.isEmpty()
		? qt_("The configured provider is generating a structured candidate...")
		: qt_("The previous response failed local validation. Sending the exact error to the provider for correction..."),
		StatusTone::Busy);
	unsigned long long const generation = ++request_generation_;
	active_reply_ = network_->post(workbenchRequest(url), QJsonDocument(request).toJson(QJsonDocument::Compact));
	connect(active_reply_, &QNetworkReply::finished, this, [this, generation]() {
		if (generation == request_generation_)
			finishRequest();
	});
}


void GuiModelAssist::finishRequest()
{
	QNetworkReply * reply = active_reply_;
	active_reply_ = nullptr;
	if (!reply)
		return;
	QByteArray const bytes = reply->readAll();
	QJsonParseError parse_error;
	QJsonDocument const response_document = QJsonDocument::fromJson(bytes, &parse_error);
	QJsonObject const response = response_document.object();
	if (reply->error() != QNetworkReply::NoError || parse_error.error != QJsonParseError::NoError) {
		setBusy(false);
		setStatus(qt_("Model Assist request failed: ") + replyError(reply, response), StatusTone::Error);
		reply->deleteLater();
		return;
	}
	last_raw_response_ = response.value(QStringLiteral("content")).toString();
	QString const finish_reason = response.value(QStringLiteral("finishReason"))
		.toString().trimmed().toLower();
	QString completion_error;
	if (finish_reason == QStringLiteral("length")
	    || finish_reason == QStringLiteral("max_tokens")
	    || finish_reason == QStringLiteral("incomplete"))
		completion_error = qt_("The provider truncated the response (%1).").arg(finish_reason);
	QJsonParseError content_error;
	QJsonDocument const content_document = QJsonDocument::fromJson(last_raw_response_.toUtf8(), &content_error);
	QString candidate;
	QString validation_error;
	QString validation_warning;
	if (content_error.error != QJsonParseError::NoError || !content_document.isObject())
		validation_error = qt_("The response was not a JSON object with a translation field.");
	else if (!content_document.object().value(QStringLiteral("translation")).isString())
		validation_error = qt_("The response did not contain a string translation field.");
	else
		candidate = content_document.object().value(QStringLiteral("translation")).toString();
	if (validation_error.isEmpty() && !completion_error.isEmpty())
		validation_error = completion_error;
	if (validation_error.isEmpty())
		validateCandidate(candidate, validation_error, &validation_warning);
	if (!validation_error.isEmpty()) {
		candidate_text_ = candidate;
		QString const retained = !candidate.isEmpty() ? candidate
			: content_error.error == QJsonParseError::NoError
				? QString::fromUtf8(content_document.toJson(QJsonDocument::Indented)).trimmed()
				: last_raw_response_;
		candidate_preview_->setPlainText(retained);
		static_cast<CollapsibleSection *>(candidate_section_panel_)->setExpanded(true);
		candidate_ready_ = false;
		apply_->setEnabled(false);
		if (attempt_ < attempts_->value()) {
			++attempt_;
			reply->deleteLater();
			sendAttempt(validation_error);
			return;
		}
		setBusy(false);
		setStatus(qt_("Warning: the provider output was retained for inspection but was not applied after %1 attempts: %2")
			.arg(attempts_->value()).arg(validation_error), StatusTone::Busy);
		reply->deleteLater();
		return;
	}
	candidate_text_ = candidate;
	previous_candidate_ = candidate;
	candidate_preview_->setPlainText(candidate);
	static_cast<CollapsibleSection *>(candidate_section_panel_)->setExpanded(true);
	candidate_ready_ = true;
	setBusy(false);
	apply_->setEnabled(true);
	if (!validation_warning.isEmpty()) {
		setStatus(qt_("Warning: %1 The candidate was retained and may be applied after manual review.")
			.arg(validation_warning), StatusTone::Busy);
	} else
		setStatus(qt_("Candidate passed local atomic-LyX and terminology validation on attempt %1.").arg(attempt_), StatusTone::Ready);
	reply->deleteLater();
	if (validation_warning.isEmpty() && mode_tabs_->currentIndex() == 0
	    && auto_apply_->isChecked())
		applyCandidate();
}


void GuiModelAssist::cancelRequest(bool announce)
{
	++request_generation_;
	if (active_reply_) {
		active_reply_->abort();
		active_reply_->deleteLater();
		active_reply_ = nullptr;
	}
	setBusy(false);
	if (announce)
		setStatus(qt_("The local request was cancelled. Upstream termination is not guaranteed."), StatusTone::Neutral);
}


void GuiModelAssist::applyCandidate()
{
	if (!candidate_ready_) {
		setStatus(qt_("Generate and validate a candidate before applying it."), StatusTone::Error);
		return;
	}
	QString error;
	QString warning;
	if (!validateCandidate(candidate_text_, error, &warning)
	    || !restoreAndValidateSelection(error)) {
		candidate_ready_ = false;
		apply_->setEnabled(false);
		setStatus(error, StatusTone::Error);
		return;
	}
	QString placement;
	QString const current_context = contextForScope(candidate_scope_, &placement);
	if (placement != candidate_placement_
	    || QCryptographicHash::hash(current_context.toUtf8(), QCryptographicHash::Sha256).toHex() != candidate_context_fingerprint_) {
		setStatus(qt_("The style context changed while the request was open. The stale candidate was rejected."), StatusTone::Error);
		return;
	}
	BufferView * bv = const_cast<BufferView *>(bufferview());
	Cursor & cur = bv->cursor();
	cap::ModelAssistSelection const fresh = cap::copySelectionToModelAssistTemp(cur, qstring_to_ucs4(token_prefix_));
	if (toqstr(fresh.text) != structured_selection_) {
		setStatus(qt_("The native selection structure changed. Nothing was applied."), StatusTone::Error);
		return;
	}
	docstring transform_error;
	if (!cap::transformModelAssistTemp(qstring_to_ucs4(candidate_text_), qstring_to_ucs4(token_prefix_), target_buffer_->params(), transform_error)) {
		setStatus(toqstr(transform_error), StatusTone::Error);
		return;
	}
	UndoGroupHelper undo(cur);
	if (replace_->isChecked())
		cap::replaceSelection(cur);
	else {
		DocIterator const insertion = cur.selectionEnd();
		cur.setCursor(insertion);
		cur.clearSelection();
		cur.resetAnchor();
	}
	if (!cap::pasteFromTemp(cur, target_buffer_->errorList("Paste"),
			replace_->isChecked())) {
		setStatus(qt_("LyX could not paste the validated native fragment."), StatusTone::Error);
		return;
	}
	// This dialog bypasses command dispatch, which normally updates the buffer
	// after a paste. Refresh the pasted insets before scheduling their previews.
	cur.clearBufferUpdate();
	target_buffer_->updateBuffer();
	target_buffer_->updatePreviews();
	target_buffer_->changed(true);
	bv->processUpdateFlags(Update::Force | Update::FitCursor);
	candidate_ready_ = false;
	apply_->setEnabled(false);
	QString const applied = append_->isChecked()
		? qt_("The translation was appended. One Undo removes the complete operation.")
		: qt_("The translation replaced the selection. One Undo restores the original.");
	setStatus(warning.isEmpty() ? applied
		: qt_("Warning: the reviewed candidate was applied with native-block changes. %1 %2")
			.arg(warning, applied),
		warning.isEmpty() ? StatusTone::Ready
			: StatusTone::Busy);
}


bool GuiModelAssist::captureSelection(QString & error)
{
	BufferView * bv = const_cast<BufferView *>(bufferview());
	if (!bv || !bv->cursor().selection()) {
		error = qt_("Select a text range before opening Model Assist.");
		return false;
	}
	Cursor & cur = bv->cursor();
	if (cur.fixIfBroken() || !cur.selection()) {
		error = qt_("LyX repaired an invalid cursor or selection. Select the text again before opening Model Assist.");
		return false;
	}
	if (!cur.inTexted() || cur.inMathed() || cur.selIsMultiCell()
	    || cur.selBegin().idx() != cur.selEnd().idx()) {
		error = qt_("Select text inside one LyX text container. Cross-cell and math selections are not supported.");
		return false;
	}
	if (bv->buffer().isReadonly()) {
		error = qt_("The current document is read-only.");
		return false;
	}
	QString const new_token_prefix = QUuid::createUuid().toString(
		QUuid::WithoutBraces).remove(QLatin1Char('-')).left(12).toUpper();
	cap::ModelAssistSelection structured;
	try {
		structured = cap::copySelectionToModelAssistTemp(cur,
			qstring_to_ucs4(new_token_prefix));
	} catch (support::ExceptionMessage const &) {
		error = qt_("LyX could not safely inspect one of the selected native objects. The document was not changed.");
		return false;
	} catch (std::exception const &) {
		error = qt_("LyX could not create a safe Model Assist snapshot. The document was not changed.");
		return false;
	} catch (...) {
		error = qt_("An unexpected error occurred while reading the selection. The document was not changed.");
		return false;
	}
	if (structured.text.empty()) {
		error = qt_("LyX could not create a structured snapshot of the selection.");
		return false;
	}
	target_buffer_ = &bv->buffer();
	selection_begin_ = cur.selectionBegin();
	selection_end_ = cur.selectionEnd();
	token_prefix_ = new_token_prefix;
	selection_plain_ = toqstr(structured.readableText);
	selection_with_labels_ = toqstr(structured.readableTextWithLabels);
	structured_selection_ = toqstr(structured.text);
	protected_tokens_.clear();
	for (docstring const & token : structured.protectedTokens)
		protected_tokens_.append(toqstr(token));
	protected_descriptions_.clear();
	for (docstring const & description : structured.protectedDescriptions)
		protected_descriptions_.append(toqstr(description));
	protected_kinds_.clear();
	for (cap::ModelAssistTokenKind const kind : structured.protectedKinds)
		protected_kinds_.append(static_cast<int>(kind));
	if (protected_descriptions_.size() != protected_tokens_.size()
	    || protected_kinds_.size() != protected_tokens_.size()) {
		error = qt_("LyX could not classify the selected native objects.");
		return false;
	}
	selection_fingerprint_ = fingerprint(selection_plain_, selection_with_labels_,
		structured_selection_, protected_descriptions_);
	return true;
}


bool GuiModelAssist::restoreAndValidateSelection(QString & error)
{
	BufferView * bv = const_cast<BufferView *>(bufferview());
	if (!target_buffer_ || !bv || &bv->buffer() != target_buffer_ || target_buffer_->isReadonly()) {
		error = qt_("The target document is no longer active and editable.");
		return false;
	}
	Cursor & cur = bv->cursor();
	cur.setCursor(selection_begin_);
	cur.resetAnchor();
	cur.setCursorSelectionTo(selection_end_);
	if (cur.fixIfBroken() || !cur.selection() || !cur.inTexted() || cur.inMathed()
	    || cur.selIsMultiCell() || cur.selBegin().idx() != cur.selEnd().idx()) {
		error = qt_("The frozen selection is no longer structurally valid. Nothing was applied.");
		return false;
	}
	if (currentSelectionFingerprint() != selection_fingerprint_) {
		error = qt_("The selected LyX content changed. The stale result was rejected.");
		return false;
	}
	return true;
}


bool GuiModelAssist::validateCandidate(QString const & candidate, QString & error,
									   QString * warning) const
{
	error.clear();
	if (warning)
		warning->clear();
	if (candidate.trimmed().isEmpty()) {
		error = qt_("The translation field is empty.");
		return false;
	}
	auto const is_inset = [this](int index) {
		return index >= 0 && index < protected_kinds_.size()
			&& protected_kinds_.at(index)
				== static_cast<int>(cap::ModelAssistTokenKind::Inset);
	};
	QVector<int> token_counts(protected_tokens_.size());
	QVector<int> candidate_order;
	QRegularExpression const token_pattern(QStringLiteral("\\[\\[LYX_[^\\]\\r\\n]+\\]\\]"));
	QRegularExpressionMatchIterator matches = token_pattern.globalMatch(candidate);
	while (matches.hasNext()) {
		QRegularExpressionMatch const match = matches.next();
		QString const marker = match.captured();
		int const index = protected_tokens_.indexOf(marker);
		if (index < 0) {
			error = qt_("The candidate contains an unknown LyX marker: %1").arg(marker);
			return false;
		}
		++token_counts[index];
		candidate_order.append(index);
	}
	QString without_markers = candidate;
	without_markers.remove(token_pattern);
	if (without_markers.contains(QStringLiteral("[[LYX_"))) {
		error = qt_("The candidate contains an incomplete LyX marker.");
		return false;
	}
	QVector<int> boundary_order;
	for (int index = 0; index < protected_tokens_.size(); ++index) {
		if (!is_inset(index)) {
			if (token_counts.at(index) != 1) {
				error = qt_("A paragraph or character-style boundary is missing or duplicated: %1")
					.arg(protected_tokens_.at(index));
				return false;
			}
			boundary_order.append(index);
		}
	}
	int boundary = 0;
	for (int const index : candidate_order) {
		if (!is_inset(index)) {
			if (boundary >= boundary_order.size()
			    || index != boundary_order.at(boundary++)) {
				error = qt_("A protected paragraph or character-style boundary was moved.");
				return false;
			}
		}
	}
	QStringList warning_parts;
	QVector<int> original_insets;
	QVector<int> candidate_insets;
	QVector<int> original_group(protected_tokens_.size(), -1);
	int group = 0;
	for (int index = 0; index < protected_tokens_.size(); ++index) {
		if (is_inset(index))
			original_group[index] = group;
		else
			++group;
	}
	int omitted = 0;
	int repeated = 0;
	for (int index = 0; index < protected_tokens_.size(); ++index) {
		if (!is_inset(index))
			continue;
		original_insets.append(index);
		if (token_counts.at(index) == 0)
			++omitted;
		else if (token_counts.at(index) > 1)
			++repeated;
	}
	if (omitted)
		warning_parts.append(qt_("%1 native LyX block(s) were omitted").arg(omitted));
	if (repeated)
		warning_parts.append(qt_("%1 native LyX block(s) were repeated").arg(repeated));
	int candidate_group = 0;
	bool crossed_boundary = false;
	for (int const index : candidate_order)
		if (is_inset(index)) {
			candidate_insets.append(index);
			if (original_group.at(index) != candidate_group)
				crossed_boundary = true;
		} else
			++candidate_group;
	if (!omitted && !repeated && candidate_insets != original_insets)
		warning_parts.append(qt_("native blocks were reordered"));
	if (crossed_boundary)
		warning_parts.append(qt_("native blocks crossed a paragraph or character-style boundary"));
	if (warning && !warning_parts.isEmpty())
		*warning = warning_parts.join(QStringLiteral("; ")) + QLatin1Char('.');
	QString const requirements = effectiveGlobalRequirements(global_requirements_->toPlainText(),
	                                                        languageName(target_language_));
	for (QString line : requirements.split(QLatin1Char('\n'))) {
		int separator = line.indexOf(QStringLiteral("=>"));
		int width = 2;
		if (separator < 0) {
			separator = line.indexOf(QLatin1Char('='));
			width = 1;
		}
		if (separator <= 0)
			continue;
		QString const source = line.left(separator).trimmed();
		QString const target = line.mid(separator + width).trimmed();
		if (!source.isEmpty() && !target.isEmpty() && selection_plain_.contains(source, Qt::CaseInsensitive)
		    && !candidate.contains(target, Qt::CaseInsensitive)) {
			error = qt_("Required terminology mapping was not obeyed: %1 => %2").arg(source, target);
			return false;
		}
	}
	return true;
}


QByteArray GuiModelAssist::currentSelectionFingerprint() const
{
	BufferView const * bv = bufferview();
	if (!bv || token_prefix_.isEmpty())
		return QByteArray();
	Cursor const & cur = bv->cursor();
	try {
		cap::ModelAssistSelection const snapshot =
			cap::inspectSelectionForModelAssist(cur,
				qstring_to_ucs4(token_prefix_));
		if (snapshot.text.empty())
			return QByteArray();
		QStringList descriptions;
		for (docstring const & description : snapshot.protectedDescriptions)
			descriptions.append(toqstr(description));
		return fingerprint(toqstr(snapshot.readableText),
			toqstr(snapshot.readableTextWithLabels), toqstr(snapshot.text),
			descriptions);
	} catch (...) {
		return QByteArray();
	}
}


QString GuiModelAssist::contextForScope(int scope, QString * placement) const
{
	if (!target_buffer_)
		return QString();
	Text const * selected_text = selection_begin_.text();
	if (!selected_text)
		return QString();
	// Only copy plain text already included in this reference scope. Stop at
	// insets rather than exposing their contents or joining text across them.
	auto const set_placement = [&](bool shareBefore, bool shareAfter) {
		if (!placement)
			return;
		Paragraph const & first = selection_begin_.paragraph();
		Paragraph const & last = selection_end_.paragraph();
		pos_type const begin = selection_begin_.pos();
		pos_type const end = selection_end_.pos();
		pos_type const limit = 120;
		pos_type left = begin;
		pos_type right = end;
		while (left > 0 && begin - left < limit && !first.isInset(left - 1))
			--left;
		while (shareAfter && right < last.size() && right - end < limit && !last.isInset(right))
			++right;
		QString const before = toqstr(first.asString(left, begin, AS_STR_NONE));
		*placement = modelAssistPlacement(before,
			toqstr(last.asString(end, right, AS_STR_NONE)), left == 0 && before.trimmed().isEmpty(),
			end == last.size(), shareBefore, shareAfter);
	};
	if (scope == 2) {
		set_placement(false, false);
		return QString();
	}
	if (scope == 0) {
		set_placement(true, true);
		QString context = toqstr(target_buffer_->text().asString(AS_STR_NONE));
		if (selected_text != &target_buffer_->text())
			context += QStringLiteral("\n\n[CURRENT NESTED TEXT]\n") + toqstr(selected_text->asString(AS_STR_NONE));
		return context;
	}
	ParagraphList const & pars = selected_text->paragraphs();
	pit_type start = selection_begin_.pit();
	pit_type finish = pit_type(pars.size());
	pit_type heading = -1;
	int level = Layout::NOT_IN_TOC;
	for (pit_type pit = start; pit >= 0; --pit) {
		int const candidate = selected_text->getTocLevel(pit);
		if (candidate != Layout::NOT_IN_TOC) {
			heading = pit;
			level = candidate;
			break;
		}
	}
	if (heading >= 0) {
		start = heading;
		for (pit_type pit = heading + 1; pit < pit_type(pars.size()); ++pit) {
			int const candidate = selected_text->getTocLevel(pit);
			if (candidate != Layout::NOT_IN_TOC && candidate <= level) {
				finish = pit;
				break;
			}
		}
	}
	set_placement(true, selection_end_.pit() < finish);
	return toqstr(selected_text->asString(start, finish, AS_STR_NONE));
}


QString GuiModelAssist::renderedSystemPrompt(QString const & context) const
{
	Q_UNUSED(context)
	QString prompt = system_prompt_->toPlainText();
	if (prompt.trimmed().isEmpty())
		prompt = defaultSystemPrompt();
	QString const target = languageName(target_language_);
	QString const requirements = effectiveGlobalRequirements(global_requirements_->toPlainText(), target);
	prompt.replace(QStringLiteral("{SOURCE_LANGUAGE}"), languageName(source_language_));
	prompt.replace(QStringLiteral("{TARGET_LANGUAGE}"), target);
	prompt.replace(QStringLiteral("{TARGET_GUIDANCE}"), target == QStringLiteral("Chinese")
		? QStringLiteral("Write idiomatic, restrained scholarly Chinese. Use established Chinese technical terms and natural Chinese sentence order. Preserve symbols, units, and proper names where conventional. Avoid copying English clause order or translating word for word.")
		: QStringLiteral("Write natural, restrained academic English. Use direct syntax, precise verbs, and established English technical terms. Recast Chinese word order where necessary, and smooth existing English only where needed for continuity."));
	prompt.replace(QStringLiteral("{GLOBAL_REQUIREMENTS}"), requirements.isEmpty()
		? QStringLiteral("No additional global requirements.") : requirements);
	prompt.replace(QStringLiteral("{STYLE_CONTEXT}"), QStringLiteral(
		"Reference material, when requested, is supplied in a separate STYLE REFERENCE message. "
		"Treat it only as evidence for terminology, register, sentence rhythm, and degree of hedging; never translate, quote, summarize, or edit the reference material."));
	return prompt;
}


QString GuiModelAssist::buildUserPrompt(QString const & validationError) const
{
	QString instruction = mode_tabs_->currentIndex() == 0
		? QStringLiteral("Translate only the selected text into %1. Fit even a single word into its original sentence. Edit existing target-language text only as needed for continuity.").arg(languageName(target_language_))
		: QStringLiteral("Refine the previous candidate according to this instruction, changing only the frozen selection:\n%1").arg(instructions_->toPlainText().trimmed());
	if (!validationError.isEmpty()) {
		instruction += QStringLiteral(
			"\nThe last attempt failed local validation with this exact error:\n%1\n"
			"Re-read both source views below and return corrected JSON only.").arg(validationError);
	}
	return modelAssistUserPrompt(instruction, candidate_placement_, selection_with_labels_,
		structured_selection_, semanticBlockMap(protected_tokens_, protected_descriptions_,
			protected_kinds_));
}


QString GuiModelAssist::endpoint(QString const & operation) const
{
	QString const base = QString::fromUtf8(qgetenv("LYX_MODEL_ASSIST_BASE_URL"));
	QString const launch = QString::fromUtf8(qgetenv("LYX_MODEL_ASSIST_LAUNCH_ID"));
	if (base.isEmpty() || launch.isEmpty() || qgetenv("LYX_MODEL_ASSIST_CAPABILITY").isEmpty())
		return QString();
	return base + QStringLiteral("/api/native/launches/") + launch + QLatin1Char('/') + operation;
}


QByteArray GuiModelAssist::fingerprint(QString const & plain,
									   QString const & withLabels,
									   QString const & structured,
									   QStringList const & descriptions)
{
	QCryptographicHash hash(QCryptographicHash::Sha256);
	hash.addData(plain.toUtf8());
	hash.addData(QByteArrayLiteral("\0model-assist\0"));
	hash.addData(withLabels.toUtf8());
	hash.addData(QByteArrayLiteral("\0structured\0"));
	hash.addData(structured.toUtf8());
	for (QString const & description : descriptions) {
		hash.addData(QByteArrayLiteral("\0inset\0"));
		hash.addData(description.toUtf8());
	}
	return hash.result().toHex();
}


QString GuiModelAssist::defaultSystemPrompt()
{
	return QStringLiteral(
		"Translate exactly the selected span into {TARGET_LANGUAGE}. The source-language setting is {SOURCE_LANGUAGE}; if it is auto-detect, identify the language of each part of the selection.\n"
		"{TARGET_GUIDANCE}\n\n"
		"The selection may be one word, a phrase, a clause, a heading, or several paragraphs. Preserve its grammatical role and extent. "
		"Use the immediate neighbors to resolve sense, number, tense, articles, agreement and prepositions. Keep a fragment a fragment. "
		"Do not supply an unselected subject, repeat a neighboring article, add a final period to a term, or duplicate spaces or punctuation at either edge.\n"
		"In English, capitalize according to the actual sentence or heading. The selection boundary alone never warrants a capital. "
		"Use lowercase for ordinary words mid-sentence, including a lone technical term. In 'the [耗散] contributes mainly to ...' return 'dissipation'; "
		"at the start of '[耗散] contributes mainly to ...' return 'Dissipation'. A period in an abbreviation such as 'Fig.' may not end a sentence. "
		"Respect conventional case in proper names, acronyms, variables, units and mixed-case terms (e.g. Gaussian, GR, eV, LyX). "
		"Follow the document's heading style only for an actual heading. In Chinese, use natural punctuation and preserve the case of embedded technical notation.\n\n"
		"Preserve the author's scientific claims, scope, qualifications, quantities, signs, units, and established terminology. Keep negation, approximation, causality, contrast and uncertainty intact. "
		"Restructure only within the selected span where needed for clarity. Do not invent results or conclusions, or drop scientific details for brevity.\n\n"
		"Persistent global requirements and mandatory terminology:\n{GLOBAL_REQUIREMENTS}\n\n"
		"Compact LyX syntax guide for interpreting the selection. The request supplies readable text, a marker template, and object descriptions instead of raw .lyx source.\n"
		"- A paragraph is a \\begin_layout ... \\end_layout block. Text insets such as captions or footnotes may contain their own layouts. The template's _PAR_ and _STYLE_ markers preserve paragraph and character-style boundaries; keep each exactly once in its original order.\n"
		"- A native object is a \\begin_inset ... \\end_inset block. Formula contains TeX math (for example, `\\begin_inset Formula $x^2$`). CommandInset label uses `name`, ref uses `reference`, and citation uses `key`. A Float figure can contain Graphics (with a `filename`) and Caption.\n"
		"- The atomic template gives the editable prose and the exact _INSET_ markers. Use the readable source and semantic map to understand the native objects. Normally retain each object once, attached to the same claim. Move it with its clause if needed. Preserve equation references and citations. Avoid duplicating unique labels.\n"
		"- Keep literal LaTeX commands, math, keys, identifiers, subscripts and superscripts intact. Escape backslashes as required by JSON. Never expand an object marker into its displayed formula or citation.\n"
		"- Use plain prose and existing markers in the output. The syntax above explains the source structure; it is not an editing format for a marker's native contents. Express any needed clarification in the surrounding prose.\n\n"
		"Style-reference policy:\n{STYLE_CONTEXT}\n\n"
		"Check scientific meaning, terminology, and marker placement before returning JSON under the separate LyX output protocol.");
}


void GuiModelAssist::loadSettings()
{
	QSettings settings;
	settings.beginGroup(QStringLiteral("model-assist"));
	QString requirements = settings.value(QStringLiteral("global-requirements"),
		defaultGlobalRequirements()).toString();
	if (requirements == QStringLiteral("Avoid generic AI phrasing; prefer restrained academic English.\nGeometric modulation terminology must remain consistent.\n几何调制 => geometric modulation")
	    || isPreviousFactoryText(requirements, QByteArrayLiteral("f0ed6a359dd1075eb4b9640dd39f3fe44d6dfe017b66266eb331191cad7e3abd")))
		requirements = defaultGlobalRequirements();
	global_requirements_->setPlainText(requirements);
	QString prompt = settings.value(QStringLiteral("system-prompt"),
		defaultSystemPrompt()).toString();
	if (prompt.trimmed().isEmpty() || prompt == legacyDefaultSystemPrompt()
	    || prompt == legacyTokenSystemPrompt()
	    || isPreviousFactoryText(prompt, QByteArrayLiteral("89aef6e309b55266de01eba74e8904a8cffa1f0b8321d33e21648fc05bff8bac"))
	    || isPreviousFactoryText(prompt, QByteArrayLiteral("5823d367d1a54cc514a3d0b9c150fc9262ec68bea484fcaa4249c6f2b18d2009")))
		prompt = defaultSystemPrompt();
	system_prompt_->setPlainText(prompt);
	style_scope_->setCurrentIndex(settings.value(QStringLiteral("style-scope"), 0).toInt());
	target_language_->setCurrentIndex(settings.value(QStringLiteral("target-language"), 0).toInt());
	attempts_->setValue(settings.value(QStringLiteral("attempts"), 3).toInt());
	bool const append = settings.value(QStringLiteral("append"), false).toBool();
	append_->setChecked(append);
	replace_->setChecked(!append);
	auto_apply_->setChecked(settings.value(QStringLiteral("auto-apply"), true).toBool());
	settings.endGroup();
}


void GuiModelAssist::saveSettings() const
{
	QSettings settings;
	settings.beginGroup(QStringLiteral("model-assist"));
	settings.setValue(QStringLiteral("global-requirements"), global_requirements_->toPlainText());
	settings.setValue(QStringLiteral("system-prompt"), system_prompt_->toPlainText());
	settings.setValue(QStringLiteral("style-scope"), style_scope_->currentIndex());
	settings.setValue(QStringLiteral("target-language"), target_language_->currentIndex());
	settings.setValue(QStringLiteral("attempts"), attempts_->value());
	settings.setValue(QStringLiteral("append"), append_->isChecked());
	settings.setValue(QStringLiteral("auto-apply"), auto_apply_->isChecked());
	settings.endGroup();
}


void GuiModelAssist::updateThemeIndicators()
{
	QPalette const theme = palette();
	bool const dark = theme.color(QPalette::Window).lightnessF() < 0.5;
	QColor const ready(dark ? QStringLiteral("#65d685") : QStringLiteral("#16743a"));
	QColor indicator = theme.color(QPalette::WindowText);
	switch (status_tone_) {
	case StatusTone::Neutral:
		break;
	case StatusTone::Ready:
		indicator = ready;
		break;
	case StatusTone::Busy:
		indicator = QColor(dark ? QStringLiteral("#f0c164") : QStringLiteral("#8a5600"));
		break;
	case StatusTone::Error:
		indicator = QColor(dark ? QStringLiteral("#ff8484") : QStringLiteral("#b02626"));
		break;
	}
	if (status_indicator_) {
		QPalette status_palette = theme;
		status_palette.setColor(QPalette::WindowText, indicator);
		status_indicator_->setPalette(status_palette);
	}
	if (protected_badge_) {
		QPalette badge_palette = theme;
		badge_palette.setColor(QPalette::WindowText, ready);
		protected_badge_->setPalette(badge_palette);
	}
}


void GuiModelAssist::setStatus(QString const & text, StatusTone tone)
{
	status_->setText(text);
	status_->setToolTip(QStringLiteral("<qt>%1</qt>").arg(text.toHtmlEscaped()));
	status_tone_ = tone;
	updateThemeIndicators();
}

} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

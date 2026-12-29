// -*- C++ -*-
/**
 * \file GuiModelAssist.h
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#ifndef GUIMODELASSIST_H
#define GUIMODELASSIST_H

#include "DialogView.h"
#include "DocIterator.h"

#include <QByteArray>
#include <QJsonArray>
#include <QStringList>
#include <QVector>

class QCheckBox;
class QBoxLayout;
class QComboBox;
class QEvent;
class QLabel;
class QNetworkAccessManager;
class QNetworkReply;
class QPlainTextEdit;
class QPushButton;
class QRadioButton;
class QResizeEvent;
class QScrollArea;
class QSpinBox;
class QTabWidget;
class QToolButton;
class QWidget;

namespace lyx {

class Buffer;

namespace frontend {

class GuiModelAssist : public DialogView
{
public:
	explicit GuiModelAssist(GuiView & lv);

private:
	bool initialiseParams(std::string const & data) override;
	void clearParams() override;
	void dispatchParams() override {}
	bool isBufferDependent() const override { return true; }
	void updateView() override {}
	void onBufferViewChanged() override;
	void onClosing(int) override;
	void changeEvent(QEvent * event) override;
	bool eventFilter(QObject * watched, QEvent * event) override;
	void resizeEvent(QResizeEvent * event) override;
	void reject() override;

	void requestCandidate();
	void sendAttempt(QString const & validationError = QString());
	void finishRequest();
	void fetchModels();
	void finishModelsRequest();
	void updateProviderModels();
	void updateReasoningEffort();
	void cancelRequest(bool announce = true);
	void applyCandidate();
	void updateModeUi();
	void updateResponsiveLayout();
	void toggleFullScreen();
	void updateFullScreenButton();
	void updateThemeIndicators();
	void setBusy(bool busy);
	enum class StatusTone { Neutral, Ready, Busy, Error };
	void setStatus(QString const & text, StatusTone tone);
	void loadSettings();
	void saveSettings() const;

	bool captureSelection(QString & error);
	bool restoreAndValidateSelection(QString & error);
	bool validateCandidate(QString const & candidate, QString & error,
						   QString * warning = nullptr) const;
	QByteArray currentSelectionFingerprint() const;
	QString contextForScope(int scope, QString * placement = nullptr) const;
	QString renderedSystemPrompt(QString const & context) const;
	QString buildUserPrompt(QString const & validationError) const;
	QString endpoint(QString const & operation) const;
	static QByteArray fingerprint(QString const & plain, QString const & withLabels,
		QString const & structured, QStringList const & descriptions);
	static QString defaultSystemPrompt();

	Buffer * target_buffer_ = nullptr;
	DocIterator selection_begin_;
	DocIterator selection_end_;
	QString selection_plain_;
	QString selection_with_labels_;
	QString structured_selection_;
	QString token_prefix_;
	QStringList protected_tokens_;
	QStringList protected_descriptions_;
	QVector<int> protected_kinds_;
	QByteArray selection_fingerprint_;
	QByteArray candidate_context_fingerprint_;
	QString candidate_placement_;
	QString candidate_text_;
	QString previous_candidate_;
	QString conversation_id_;
	QString last_raw_response_;
	int candidate_scope_ = 0;
	int attempt_ = 0;
	bool candidate_ready_ = false;
	unsigned long long request_generation_ = 0;

	QNetworkAccessManager * network_;
	QNetworkReply * active_reply_ = nullptr;
	QNetworkReply * models_reply_ = nullptr;
	QTabWidget * mode_tabs_;
	QComboBox * source_language_;
	QComboBox * target_language_;
	QComboBox * provider_;
	QComboBox * model_;
	QComboBox * reasoning_effort_;
	QLabel * reasoning_effort_label_;
	QString candidate_reasoning_effort_;
	QJsonArray provider_records_;
	QComboBox * style_scope_;
	QRadioButton * replace_;
	QRadioButton * append_;
	QCheckBox * auto_apply_;
	QSpinBox * attempts_;
	QPlainTextEdit * global_requirements_;
	QPlainTextEdit * system_prompt_;
	QPlainTextEdit * instructions_;
	QPlainTextEdit * selection_preview_;
	QPlainTextEdit * structured_preview_;
	QPlainTextEdit * candidate_preview_;
	QWidget * candidate_section_panel_;
	QLabel * status_;
	QLabel * status_indicator_ = nullptr;
	QLabel * protected_badge_ = nullptr;
	QLabel * configuration_;
	QScrollArea * scroll_area_ = nullptr;
	QBoxLayout * request_columns_ = nullptr;
	QBoxLayout * language_columns_ = nullptr;
	QBoxLayout * result_behavior_ = nullptr;
	QBoxLayout * advanced_options_ = nullptr;
	QBoxLayout * footer_layout_ = nullptr;
	QToolButton * full_screen_ = nullptr;
	bool was_maximized_ = false;
	StatusTone status_tone_ = StatusTone::Neutral;
	QPushButton * refresh_models_;
	QPushButton * generate_;
	QPushButton * apply_;
	QPushButton * cancel_;
};

} // namespace frontend
} // namespace lyx

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

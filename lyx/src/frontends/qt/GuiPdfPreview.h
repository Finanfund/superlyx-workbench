// -*- C++ -*-

#ifndef GUIPDFPREVIEW_H
#define GUIPDFPREVIEW_H

#include "DockView.h"
#include <QtGlobal>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include "PdfBuildWatch.h"
#include <QByteArray>
#include <QHash>
#include <QJsonObject>
#include <QPointF>
#include <QString>
#include <QUrl>
#include <functional>
#include <memory>
#include <string>

class QActionGroup;
class QComboBox;
class QDoubleSpinBox;
class QNetworkAccessManager;
class QNetworkReply;
class QPdfDocument;
class QTimer;
class QLabel;
class QResizeEvent;
class QToolButton;

namespace lyx {
namespace frontend {

class PdfPreviewCanvas;
class PdfPreviewDivider;
class PdfPreviewStateBadge;

class GuiPdfPreview : public DockView {
public:
	GuiPdfPreview(GuiView & parent);
	~GuiPdfPreview() override;
	QSize sizeHint() const override;
	QColor graphicPaper() const;
	void shutdownNativeLaunch();
	bool initialiseParams(std::string const & data) override;
	void clearParams() override {}
	void dispatchParams() override {}
	bool isBufferDependent() const override { return true; }
	void updateView() override;

	bool canHandleForwardSearch() const;
	bool usesSourceSnapshot() const { return sourceSnapshot_; }
	QString sourceSnapshotDigest() const { return sourceSnapshotDigest_; }
	void forwardSearch(int line, int sourceBodyLine);
	void requestBuild(QString const & trigger = QStringLiteral("manual"));
	void documentSaved();
	bool managesOverleafDocument(QString const & path) const;
	QJsonObject liveOverleafSync(QJsonObject const & request);
	void setOverleafAutoSyncInterval(int minutes);
	void setOverleafAutoSyncIntervalChangedHandler(std::function<void(int)> handler);
	void leavePdfFullScreen();
	bool eventFilter(QObject * watched, QEvent * event) override;

protected:
	void resizeEvent(QResizeEvent * event) override;

protected Q_SLOTS:
	void onBufferViewChanged();

private Q_SLOTS:
	void build();
	void fitWidth();
	void zoomChanged(double value);
	void pollStatus();

private:
	struct Context {
		bool valid = false;
		QString baseUrl;
		QString projectId;
		QString launchId;
		QString capability;
		QString canonicalLyxPath;
	};
	struct LiveSync {
		QString documentId;
		QString path;
		QString direction;
		QJsonObject result;
	};

	void readContext();
	void requestStatus();
	void postBuild(QByteArray const & payload, bool allowRetry);
	void retireBuild();
	void sendMode();
	void sendCompiler();
	void openInReader();
	void postEdit(int page, QPointF point);
	void loadPdf(QString const & path, QString const & revisionId);
	void updateState();
	void setState(QString const & state);
	void updatePageLabel();
	void showSyncTeXStatus(QString const & message);
	void updateControls();
	QString overleafSyncBlocker(bool checkDisk) const;
	bool saveBeforeOverleafSync(bool automatic);
	QString syncLanguageError();
	QString adaptiveSettingsKey() const;
	void checkAutomaticOverleafSync();
	void startOverleafSync(bool automatic = false);
	void showOverleafSyncStatus(QString const & message, int checkpoint, bool failed = false);
	void finishLiveOverleafSync(QString const & requestId, QByteArray const & bytes, int httpStatus);
	bool canRequestBuild() const;
	bool settingsUpdatePending() const { return modeUpdatePending_ || compilerUpdatePending_; }
	void togglePreview();
	void togglePdfFullScreen();
	void suspendPdfFullScreen();
	void updatePdfFullScreenButton();
	void updateEdgeControls();
	bool canHandleInverseSearch() const;
	QString endpoint(QString const & suffix) const;
	void sendRequest(QString const & method, QString const & suffix,
		QByteArray const & body, std::function<void(QByteArray const &, int)> done);
	void sendRequestUrl(QString const & method, QUrl const & url,
		QByteArray const & body, std::function<void(QByteArray const &, int)> done);
	bool activeBufferMatchesContext() const;
	bool canonicalBufferUnsaved() const;

	Context context_;
	GuiView & guiView_;
	bool shutdownRequested_ = false;
	std::unique_ptr<QPdfDocument> document_;
	QNetworkAccessManager * network_ = nullptr;
	PdfPreviewCanvas * canvas_ = nullptr;
	QTimer * statusTimer_ = nullptr;
	QTimer * overleafAutoSyncTimer_ = nullptr;
	PdfPreviewStateBadge * statusLabel_ = nullptr;
	QLabel * pageLabel_ = nullptr;
	QComboBox * modeCombo_ = nullptr;
	QComboBox * engineCombo_ = nullptr;
	QDoubleSpinBox * zoomSpin_ = nullptr;
	QToolButton * buildButton_ = nullptr;
	QToolButton * saveButton_ = nullptr;
	QToolButton * openInReaderButton_ = nullptr;
	QToolButton * overleafSyncButton_ = nullptr;
	QToolButton * overleafAutoSyncButton_ = nullptr;
	QActionGroup * overleafAutoSyncChoices_ = nullptr;
	std::function<void(int)> overleafAutoSyncIntervalChanged_;
	QToolButton * fullScreenButton_ = nullptr;
	QWidget * edgeControls_ = nullptr;
	PdfPreviewDivider * divider_ = nullptr;
	QToolButton * edgeSyncButton_ = nullptr;
	QToolButton * edgeInverseButton_ = nullptr;
	QToolButton * edgeCloseButton_ = nullptr;
	QToolButton * zoomOutButton_ = nullptr;
	QToolButton * zoomInButton_ = nullptr;

	QByteArray splitLayout_;
	bool restoreFullScreenOnShow_ = false;
	QString status_ = QStringLiteral("unmanaged");
	QString revisionId_;
	QString sourceDigest_;
	QString serverGenerationDigest_;
	QString serverBuildState_;
	QString canonicalDigest_;
	QString pdfPath_;
	QString rootTexFile_;
	QString generationError_;
	QString mode_ = QStringLiteral("manual");
	QString confirmedMode_ = QStringLiteral("manual");
	QString defaultEngine_ = QStringLiteral("pdflatex");
	QString confirmedEngineOverride_;
	bool adaptiveSupported_ = false;
	QString modeError_;
	QString compilerError_;
	bool sourceSnapshot_ = false;
	QString sourceSnapshotDigest_;
	bool synctexAvailable_ = false;
	bool building_ = false;
	bool saveBuildPending_ = false;
	bool modeUpdatePending_ = false;
	bool compilerUpdatePending_ = false;
	bool statusHydrated_ = false;
	bool statusInFlight_ = false;
	bool statusRefreshPending_ = false;
	QNetworkReply * buildReply_ = nullptr;
	PdfBuildWatch buildWatch_;
	quint64 buildStatusFloor_ = 0;
	QString lastBuildCompletedAt_;
	QString lastServerRevision_;
	QString buildError_;
	QByteArray retryPayload_;
	bool overleafStatusAvailable_ = false;
	bool overleafSyncAvailable_ = false;
	bool overleafAutoSyncChecking_ = false;
	bool overleafAutoSyncDeferred_ = false;
	QHash<QString, LiveSync> liveOverleafSyncs_;
	QString liveOverleafSyncId_;
	std::shared_ptr<const bool> overleafSyncLock_;
	std::shared_ptr<const bool> liveOverleafSyncLock_;
	quint64 statusSequence_ = 0;
	quint64 commandSequence_ = 0;
};

} // namespace frontend
} // namespace lyx
#else

namespace lyx {
namespace frontend {

class GuiPdfPreview : public DockView {
public:
	GuiPdfPreview(GuiView & parent);
	~GuiPdfPreview() override = default;
	bool initialiseParams(std::string const & /*data*/) override { return true; }
	void clearParams() override {}
	void dispatchParams() override {}
	bool isBufferDependent() const override { return false; }
	void updateView() override {}
};

} // namespace frontend
} // namespace lyx
#endif

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

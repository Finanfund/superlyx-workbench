// -*- C++ -*-

#ifndef PDFPREVIEWDIVIDER_H
#define PDFPREVIEWDIVIDER_H

#include <QtGlobal>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include <QObject>
#include <QPoint>
#include <QPointer>
#include <QRect>

#include <optional>

class QDockWidget;
template<typename T> class QFutureWatcher;
class QMainWindow;
class QMouseEvent;
class QWidget;

namespace lyx {
namespace frontend {

struct DividerBlurFrames;
class DividerBlurPane;

class PdfPreviewDivider : public QObject {
public:
	PdfPreviewDivider(QMainWindow & window, QDockWidget & preview, QWidget & edgeControls);
	~PdfPreviewDivider() override;
	bool isDragging() const { return drag_.has_value(); }

private:
	struct Drag {
		QPointer<QWidget> editor;
		QRect editorRect;
		QRect previewRect;
		QRect indicator;
		QPoint edgeControlsStart;
		int startX;
		int startWidth;
		int minimumWidth;
		int maximumWidth;
		int widthDirection;
	};

	bool eventFilter(QObject * watched, QEvent * event) override;
	bool startDrag(QMouseEvent const & event);
	void prepareBlur(QWidget & editor);
	int seamX() const;
	void positionBlurPanes();
	void positionEdgeControls();
	int targetWidth(int x) const;
	void cancelDrag();

	QMainWindow & window_;
	QDockWidget & preview_;
	QPointer<QWidget> edgeControls_;
	QPointer<DividerBlurPane> editorBlur_;
	QPointer<DividerBlurPane> previewBlur_;
	QPointer<QWidget> indicator_;
	QFutureWatcher<DividerBlurFrames> * blurWatcher_ = nullptr;
	std::optional<Drag> drag_;
};

} // namespace frontend
} // namespace lyx
#endif

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

#include "../qt/PdfPreviewControlPanel.h"

#include <QEventLoop>
#include <QLabel>
#include <QTemporaryDir>

using lyx::frontend::PdfPreviewControlPanel;

static void mouse(QWidget & widget, QEvent::Type type, QPoint point)
{
	QMouseEvent event(type, point, widget.mapToGlobal(point),
		type == QEvent::MouseMove ? Qt::NoButton : Qt::LeftButton,
		type == QEvent::MouseButtonRelease ? Qt::NoButton : Qt::LeftButton, Qt::NoModifier);
	QApplication::sendEvent(&widget, &event);
}

static void hold(QWidget & widget)
{
	mouse(widget, QEvent::MouseButtonPress, widget.rect().center());
	QEventLoop loop;
	QTimer::singleShot(500, Qt::PreciseTimer, &loop, &QEventLoop::quit);
	loop.exec();
}

int main(int argc, char ** argv)
{
	QApplication app(argc, argv);
	QTemporaryDir settings;
	if (!settings.isValid())
		return 1;
	app.setOrganizationName("PreviewTests");
	app.setApplicationName("Toolbar");
	QSettings::setDefaultFormat(QSettings::IniFormat);
	QSettings::setPath(QSettings::IniFormat, QSettings::UserScope, settings.path());
	for (bool reopen : {false, true}) {
		PdfPreviewControlPanel panel(nullptr);
		QLabel title("Preview", &panel);
		QToolButton action(&panel);
		QComboBox selector(&panel);
		title.setObjectName("title");
		action.setObjectName("action");
		selector.setObjectName("selector");
		selector.addItem("Compiler");
		action.setCheckable(true);
		panel.resize(450, 80);
		panel.setGroups({&title, &action}, {&selector});
		panel.show();
		app.processEvents();
		if (!reopen) {
			auto const center = action.rect().center();
			mouse(action, QEvent::MouseButtonPress, center);
			mouse(action, QEvent::MouseButtonRelease, center);
			if (!action.isChecked())
				return 2;
			hold(action);
			auto const point = selector.geometry().center() - QPoint(5, 0);
			mouse(panel, QEvent::MouseMove, point);
			mouse(panel, QEvent::MouseButtonRelease, point);
			app.processEvents();
			if (!action.isChecked())
				return 3;
			hold(selector);
			if (QApplication::activePopupWidget())
				return 4;
			QKeyEvent escape(QEvent::KeyPress, Qt::Key_Escape, Qt::NoModifier);
			QApplication::sendEvent(&panel, &escape);
			mouse(panel, QEvent::MouseButtonRelease, title.geometry().topLeft());
			app.processEvents();
		}
		if (action.x() >= selector.x() || action.y() <= title.geometry().bottom())
			return 5;
		panel.resize(90, 160);
		app.processEvents();
	}
	return 0;
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.

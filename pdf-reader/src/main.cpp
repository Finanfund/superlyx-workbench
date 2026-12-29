#include "ReaderWindow.h"

#include <QApplication>
#include <QIcon>

int main(int argc, char **argv)
{
    QApplication application(argc, argv);
    application.setApplicationName(QStringLiteral("SuperLyX PDF Reader"));
    QApplication::setWindowIcon(QIcon(QStringLiteral(":/assets/superlyx-pdf-reader.png")));

    pdfreader::ReaderWindow window;
    window.show();
    const QStringList arguments = application.arguments();
    if (arguments.size() > 1)
        window.openPdf(arguments.at(1));
    return application.exec();
}

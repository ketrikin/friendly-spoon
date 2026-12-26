"""Matplotlib backend: plt.show() sends each figure to the console as a PNG."""

import io

from matplotlib._pylab_helpers import Gcf
from matplotlib.backend_bases import FigureManagerBase
from matplotlib.backends.backend_agg import FigureCanvasAgg

_SCALE = 2  # render at 2x so plots stay sharp on high-density screens


def emit_figure(fig):
    from spoon import emit_image

    buf = io.BytesIO()
    fig.savefig(buf, format="png", dpi=fig.dpi * _SCALE)
    emit_image(buf.getvalue(), scale=_SCALE)


class FigureManager(FigureManagerBase):
    def show(self):
        emit_figure(self.canvas.figure)

    @classmethod
    def pyplot_show(cls, *, block=None):
        for manager in Gcf.get_all_fig_managers():
            manager.show()
        # show(block=False) keeps figures open for further drawing
        if block is not False:
            Gcf.destroy_all()


class FigureCanvas(FigureCanvasAgg):
    manager_class = FigureManager

import os
import tempfile
import threading
import unittest

import probe


class RescueTests(unittest.TestCase):
    def test_rescue_writer_waits_for_the_real_reader_not_the_keeper(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "fifo")
            os.mkfifo(path)
            keeper = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
            waiting = threading.Event()

            class ReaderOpened(threading.Event):
                def wait(self, timeout=None):
                    waiting.set()
                    return super().wait(timeout)

            opened = ReaderOpened()
            failures = []

            def rescue():
                try:
                    probe.free_reader(path, opened)
                except Exception as error:
                    failures.append(error)

            writer = threading.Thread(target=rescue)
            writer.start()
            reader = None
            try:
                self.assertTrue(waiting.wait(5), "rescue never reached the reader-open handshake")
                # The real reader deliberately has not called open until the
                # rescue has paired with the keeper and reached its handshake.
                reader = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
                with self.assertRaises(BlockingIOError):
                    os.read(reader, 1)  # A closed rescue would incorrectly report EOF.
                opened.set()
                writer.join(5)
                self.assertFalse(writer.is_alive(), "rescue did not release its writer")
                self.assertEqual(failures, [])
                self.assertEqual(os.read(reader, 1), b"")
            finally:
                opened.set()
                writer.join(5)
                if reader is not None:
                    os.close(reader)
                os.close(keeper)


if __name__ == "__main__":
    unittest.main()

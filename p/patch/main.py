from unittest.mock import patch
import app

with patch('app.Row.show', return_value='x'):
    print(app.run())
